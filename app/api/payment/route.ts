import { NextResponse } from 'next/server';
import { redis } from '@/lib/redis';

const BOT_USER_TOKEN = process.env.BOT_USER_TOKEN;
const BOT_INVOICE_TOKEN = process.env.BOT_INVOICE_TOKEN;
const ADMIN_IDS = [1837180242, 5935735649];
const MACRO_SECRET = process.env.MACRO_WEBHOOK_SECRET || 'spideyy_qris_secret_1818';

// Escape karakter HTML biar data akun (password dll) nggak bikin Telegram nolak pesan
const escapeHtml = (s: any) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Ambil nominal rupiah dari teks notifikasi MacroDroid (misal: "Rp15.247", "Rp 15.247,00", "IDR 15,247")
function extractAmountFromNotif(text: string): number | null {
  const match = text.match(/(?:Rp\.?|IDR)\s*([\d.,]+)/i);
  if (!match) return null;
  const cleaned = match[1]
    .replace(/[.,]+$/, '')
    .replace(/[.,]00$/, '')
    .replace(/[.,]/g, '');
  const num = Number(cleaned);
  return Number.isFinite(num) && num > 0 ? num : null;
}

// Wrapper Telegram: fetch() nggak throw pas Telegram balas 400, jadi wajib cek res.ok
async function tg(token: string | undefined, method: string, body: any): Promise<boolean> {
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      console.error(`[TG ${method} ERROR]`, res.status, await res.text());
      return false;
    }
    return true;
  } catch (err) {
    console.error(`[TG ${method} EXCEPTION]`, err);
    return false;
  }
}

// Kirim pesan HTML; kalau gagal parse (tag rusak dll), kirim ulang sebagai teks biasa
async function sendSafe(token: string | undefined, chatId: number | string, text: string): Promise<boolean> {
  const ok = await tg(token, 'sendMessage', { chat_id: chatId, text, parse_mode: 'HTML' });
  if (ok) return true;
  return tg(token, 'sendMessage', { chat_id: chatId, text });
}

// Biar URL webhook bisa dites dari browser: buka /api/autoorder/webhook, harus muncul {"ok":true}
export const dynamic = 'force-dynamic';
export async function GET() {
  console.log('[WEBHOOK] health check GET');
  return NextResponse.json({ ok: true, service: 'autoorder-webhook' });
}

export async function POST(req: Request) {
  try {
    const rawData = await req.json();

    // 💳 PAYMENT WEBHOOK (Nangkap notifikasi dari MacroDroid)

    // Update Telegram yang nyasar ke endpoint ini cukup di-ack
    const isTelegramUpdate = rawData.update_id !== undefined;
    if (isTelegramUpdate) return NextResponse.json({ ok: true });

    // 🛡️ SECURITY 1: VALIDASI HEADER SECRET MACRODROID
    const incomingSecret = req.headers.get('x-macro-secret');
    if (!incomingSecret || incomingSecret !== MACRO_SECRET) {
      console.error('[SECURITY] Secret MacroDroid tidak valid');
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const notifText = `${rawData.title || ''} ${rawData.text || ''}`.trim();
    const paidAmount = extractAmountFromNotif(notifText);

    console.log('[WEBHOOK] incoming macrodroid notif', {
      app: rawData.app,
      paidAmount,
      notifText,
    });

    if (!paidAmount) {
      return NextResponse.json({ ok: true, ignored: 'no amount detected' });
    }

    const orderIdRaw = await redis.get(`pending_amount:${paidAmount}`);
    const order_id = orderIdRaw ? String(orderIdRaw) : null;

    if (!order_id) {
      console.log('[WEBHOOK] Tidak ada order pending untuk nominal:', paidAmount);
      return NextResponse.json({ ok: true, ignored: 'no matching pending order' });
    }

    const orderString = await redis.get(`order:${order_id}`);
    if (!orderString) {
      console.error('[WEBHOOK] Order not found di Redis, key dicari:', `order:${order_id}`);
      return NextResponse.json({ error: 'Order not found' }, { status: 404 });
    }

    const order = typeof orderString === 'string' ? JSON.parse(orderString) : orderString;

    if (order.status === 'EXPIRED') {
      await redis.del(`pending_amount:${paidAmount}`);
      return NextResponse.json({ ok: true, ignored: 'order already expired' });
    }

    // 🛡️ SECURITY 2: CEK DOUBLE PENGIRIMAN
    if (order.delivered) {
      return NextResponse.json({ success: true, message: 'Already delivered' });
    }

    const firstTime = order.status !== 'PAID' && order.status !== 'SUCCESS';
    order.status = 'PAID';
    await redis.set(`order:${order_id}`, JSON.stringify(order));
    await redis.del(`pending_amount:${paidAmount}`);
    if (firstTime) await redis.incr('autoorder_total_tx');

    const productsData = await redis.get('autoorder_products');
    const products = typeof productsData === 'string' ? JSON.parse(productsData) : (productsData || []);
    const product = products.find((p: any) => String(p.id) === String(order.productId)) || { name: 'Produk' };

    // Catat riwayat penjualan untuk sinkronisasi ke Dashboard (ops.spideyy.site)
    if (firstTime) {
      const paidAt = new Date().toISOString();
      order.paidAt = paidAt;
      await redis.set(`order:${order_id}`, JSON.stringify(order));

      await redis.lpush(
        'autoorder_sales',
        JSON.stringify({
          orderId: order_id,
          date: paidAt,
          productId: order.productId,
          categoryName: product.name || 'Produk',
          qty: Number(order.qty) || 1,
          price: Number(order.price) || 0,
          totalPrice: Number(order.totalPrice) || paidAmount,
          skuId: order.skuId || '-',
        })
      );
    }

    const targetProduct = product.masterId ? products.find((p: any) => String(p.id) === String(product.masterId)) : product;

    // A. Kirim Produk ke User
    const userChatId = order.buyerUsername?.replace('tg_', '');
    let delivered = true;
    let deliveryFailedRetryable = false;

    if (!userChatId) {
      // Dulu kasus ini lolos diam-diam. Sekarang dianggap gagal kirim + admin dikabarin.
      console.error('[WEBHOOK] buyerUsername kosong/tidak valid untuk order', order_id, order.buyerUsername);
      delivered = false;
    }

    if (userChatId) {
      const activeBotToken = order.botToken || BOT_USER_TOKEN;

      if (order.qrisMsgId) {
        tg(activeBotToken, 'deleteMessage', { chat_id: userChatId, message_id: order.qrisMsgId });
      }

      if (!order.receiptSent) {
        order.receiptSent = await sendSafe(
          activeBotToken,
          userChatId,
          `📄 <b>PEMBAYARAN BERHASIL</b>\n\nRef: ${escapeHtml(order_id)}\nTotal: Rp ${Number(order.totalPrice).toLocaleString('id-ID')}`
        );
      }

      const assignedAccount = order.heldAccount;

      if (!assignedAccount) {
        // Akun nggak ke-hold pas order dibuat -> nggak ada yang bisa dikirim
        console.error('[WEBHOOK] heldAccount kosong untuk order', order_id);
        delivered = false;
      } else {
        const snkTemplate = order.snk;
        const safeAccount = escapeHtml(assignedAccount);
        let fullResult = '';

        if (snkTemplate && snkTemplate.includes('{produk}')) {
          // pakai function replacer biar karakter "$" di akun nggak dianggap pola replace
          fullResult = snkTemplate.replace('{produk}', () => safeAccount);
        } else {
          fullResult = `AKUN:\n${safeAccount}\n\n${snkTemplate || ''}`;
        }

        delivered = await sendSafe(activeBotToken, userChatId, fullResult);
        if (!delivered) deliveryFailedRetryable = true;

        if (delivered && order.notes) {
          await sendSafe(activeBotToken, userChatId, order.notes);
        }
      }
    }

    order.delivered = delivered;
    await redis.set(`order:${order_id}`, JSON.stringify(order));

    // B. Update Laporan di Bot Invoice (Admin)
    try {
      if (order.pendingInvoiceMsgId) {
        await tg(BOT_INVOICE_TOKEN, 'deleteMessage', { chat_id: ADMIN_IDS[0], message_id: order.pendingInvoiceMsgId });
      }

      const paidMsg = `📦 <b>PESANAN TERBAYAR</b>\n\n📄 <b>REFERENSI</b>\n${escapeHtml(order_id)}\n\n🛍️ <b>Rincian Produk</b>\nNama: ${escapeHtml(product.name)}\nKuantitas: ${escapeHtml(order.qty)}\nSKU: ${escapeHtml(order.skuId)}\nHarga: Rp ${Number(order.price).toLocaleString('id-ID')}\nTotal Harga: Rp ${Number(order.totalPrice).toLocaleString('id-ID')}\nMetode Pembayaran: QRIS\n\n👤 <b>Rincian Pembeli</b>\nID Telegram: <code>${escapeHtml(order.buyerUsername?.replace('tg_', ''))}</code>\nUsername: ${order.username && order.username !== '-' ? '@' + escapeHtml(order.username) : '-'}\nNama: ${escapeHtml(order.buyerName || '-')}\nEmail: ${escapeHtml(order.buyerEmail || '-')}\nWhatsApp: ${escapeHtml(order.buyerWa || '-')}\n\n🔑 <b>Data Akun:</b>\n<code>${escapeHtml(order.heldAccount || '-')}</code>`;

      await sendSafe(BOT_INVOICE_TOKEN, ADMIN_IDS[0], paidMsg);

      // Kalau akun gagal terkirim ke buyer, kasih tau admin biar bisa kirim manual
      if (!delivered) {
        await sendSafe(
          BOT_INVOICE_TOKEN,
          ADMIN_IDS[0],
          `🚨 <b>GAGAL KIRIM AKUN KE BUYER</b>\n\nRef: ${escapeHtml(order_id)}\nBuyer ID: <code>${escapeHtml(userChatId)}</code>\n\nPembayaran SUDAH masuk. Cek log & kirim akun manual.`
        );
      }

      if (targetProduct) {
        const currentStock = targetProduct.stock || 0;
        if (currentStock === 1) {
          await sendSafe(BOT_INVOICE_TOKEN, ADMIN_IDS[0], `⚠️ LOW STOCK\n\nproduk dibawah hampir habis.\nproduk: ${escapeHtml(targetProduct.name)}\nstock tersisa: 1`);
        } else if (currentStock === 0) {
          await sendSafe(BOT_INVOICE_TOKEN, ADMIN_IDS[0], `❗ OUT OF STOCK\n\nproduk dibawah habis.\nproduk: ${escapeHtml(targetProduct.name)}`);
        }
      }
    } catch (err) {
      console.error('[ADMIN FLOW ERROR]', err);
    }

    if (deliveryFailedRetryable) {
      return NextResponse.json({ error: 'Delivery failed' }, { status: 500 });
    }

    return NextResponse.json({ success: true });
  } catch (e: any) {
    console.error('[WEBHOOK ERROR]', e);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}
