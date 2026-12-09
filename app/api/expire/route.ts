import { NextResponse } from 'next/server';
import { redis } from '@/lib/redis';
import { verifySignatureAppRouter } from "@upstash/qstash/nextjs";

const BOT_USER_TOKEN = process.env.BOT_USER_TOKEN || '';
const BOT_INVOICE_TOKEN = process.env.BOT_INVOICE_TOKEN || '';
const ADMIN_IDS = [1837180242, 5935735649];

function safeJsonParse<T>(data: any, fallback: T): T {
  if (!data) return fallback;
  if (typeof data === 'object') return data;
  try { return JSON.parse(data) as T; } catch (e) { return fallback; }
}

async function sendMessage(chatId: number, text: string, token: string = BOT_USER_TOKEN) {
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, text: text, parse_mode: 'HTML' }) });
}

async function editInvoiceMessageText(chatId: number, messageId: number, text: string) {
  const url = `https://api.telegram.org/bot${BOT_INVOICE_TOKEN}/editMessageText`;
  await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, message_id: messageId, text: text, parse_mode: 'HTML' }) });
}

async function handler(req: Request) {
  try {
    const body = await req.json();
    const { orderId, chatId } = body;

    if (!orderId || !chatId) {
      return NextResponse.json({ error: "Missing orderId or chatId" }, { status: 400 });
    }

    const checkOrderStr = await redis.get(`order:${orderId}`);
    if (!checkOrderStr) return NextResponse.json({ ok: true });
    
    const checkOrder = safeJsonParse<any>(checkOrderStr, null);
    
    if (checkOrder && checkOrder.status === 'PENDING') {
      checkOrder.status = 'EXPIRED';
      await redis.set(`order:${orderId}`, JSON.stringify(checkOrder));

      if (checkOrder.totalPrice) {
        await redis.del(`pending_amount:${checkOrder.totalPrice}`);
      }

      const pData = await redis.get('autoorder_products');
      let pList = safeJsonParse<any[]>(pData, []);
      let cProduct = pList.find((p) => String(p.id) === String(checkOrder.productId));
      let cTarget = cProduct && cProduct.masterId ? pList.find((p) => String(p.id) === String(cProduct.masterId)) : cProduct;

      if (cTarget && checkOrder.heldStockItems && checkOrder.heldStockItems.length > 0) {
         const inventoryKey = `inventory:${cTarget.id}`;
         for (const item of [...checkOrder.heldStockItems].reverse()) {
             await redis.lpush(inventoryKey, JSON.stringify(item));
         }
         cTarget.stock = await redis.llen(inventoryKey);
         cTarget.stocks = [];
         await redis.set('autoorder_products', JSON.stringify(pList));
      }

      const activeBotToken = checkOrder.botToken || BOT_USER_TOKEN;

      if (checkOrder.qrisMsgId) {
        await fetch(`https://api.telegram.org/bot${activeBotToken}/deleteMessage`, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify({ chat_id: chatId, message_id: checkOrder.qrisMsgId })
        });
      }

      const autoExpiredMsg = `PESANAN KEDALUWARSA\n\nRef ID: <code>${orderId}</code>\n\nKamu tidak dapat lagi membayar tagihan ini. Jika Kamu ingin membeli, silakan lakukan pembelian ulang.\n\n(n.) uang akan dikembalikan dan biaya akan dipotong oleh owner sesuai dengan urutan yang tertera jika Kamu tetap membayar tagihan yang sudah kedaluwarsa.`;
      await sendMessage(chatId, autoExpiredMsg, activeBotToken);

      if (checkOrder.pendingInvoiceMsgId) {
        const adminCancelMsg = `<b>PESANAN KEDALUWARSA</b>\n\n<b>REF:</b> ${orderId}\n\n🛍️ <b>Rincian Produk</b>\nNama: ${cProduct?.name || '-'}\nKuantitas: ${checkOrder.qty}\nSKU: ${checkOrder.skuId || '-'}\nHarga: Rp ${Number(checkOrder.price).toLocaleString('id-ID')}\nTotal Harga: Rp ${Number(checkOrder.totalPrice).toLocaleString('id-ID')}\nMetode Pembayaran: QRIS\n\n👤 <b>Rincian Pembeli</b>\nId telegram: <code>${checkOrder.buyerUsername?.replace('tg_', '') || chatId}</code>\nUsername: ${checkOrder.username ? '@'+checkOrder.username : '-'}\nNama: ${checkOrder.buyerName || '-'}\nEmail: ${checkOrder.buyerEmail || '-'}\nNomor Whatsapp: ${checkOrder.buyerWa || '-'}`;
        await editInvoiceMessageText(ADMIN_IDS[0], checkOrder.pendingInvoiceMsgId, adminCancelMsg);
      }
    }

    return NextResponse.json({ ok: true, message: "Order expired successfully" });
  } catch (err) {
    console.error('QStash expire error:', err);
    return NextResponse.json({ error: "Internal Server Error" }, { status: 500 });
  }
}

export const POST = verifySignatureAppRouter(handler);