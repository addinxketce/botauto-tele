import { NextResponse } from 'next/server';
import { redis } from '@/lib/redis';
import { Client } from "@upstash/qstash";

export const maxDuration = 60;

const qstash = new Client({ 
  token: process.env.QSTASH_TOKEN!,
  baseUrl: process.env.QSTASH_URL! 
});

const BOT_USER_TOKEN = process.env.BOT_USER_TOKEN || '';
const BOT_CABANG_TOKEN = process.env.BOT_CABANG_TOKEN || '';
const BOT_INVOICE_TOKEN = process.env.BOT_INVOICE_TOKEN || '';
const ADMIN_IDS = [1837180242, 5935735649, 6334370319];
const STATIC_QRIS_DATA = process.env.STATIC_QRIS_DATA || '';
const STATIC_QRIS_IMAGE_URL = process.env.STATIC_QRIS_IMAGE_URL || '';

interface StockItem { sku: string; accountData: string; }
interface Product {
  id: string;
  name: string;
  price: number;
  priceBot2?: number;      
  isActiveBot2?: boolean;
  masterId?: string;
  stock?: number;
  stocks?: StockItem[];
  description?: string;
  snk?: string;
  notes?: string;
}

function safeJsonParse<T>(data: any, fallback: T): T {
  if (!data) return fallback;
  if (typeof data === 'object') return data;
  try {
    return JSON.parse(data) as T;
  } catch (e) {
    return fallback;
  }
}

function getProductStock(p: any, allProducts: Product[]): number {
  const master = p.masterId ? allProducts.find((m: any) => String(m.id) === String(p.masterId)) : p;
  return master ? ((master.stocks && Array.isArray(master.stocks) ? master.stocks.length : 0) || master.stock || 0) : 0;
}

function generateDynamicQris(staticQris: string, amount: number): string {
  const qrisBase = staticQris.trim().slice(0, -4).replace('010211', '010212');
  const parts = qrisBase.split('5802ID');
  if (parts.length !== 2) return staticQris.trim();
  const amtStr = String(amount);
  const tag54 = `54${amtStr.length.toString().padStart(2, '0')}${amtStr}`;
  const payload = `${parts[0]}${tag54}5802ID${parts[1]}`;
  let crc = 0xFFFF;
  for (let i = 0; i < payload.length; i++) {
    crc ^= payload.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xFFFF;
      } else {
        crc = (crc << 1) & 0xFFFF;
      }
    }
  }
  return payload + (crc & 0xFFFF).toString(16).toUpperCase().padStart(4, '0');
}

async function _sendMessage(chatId: number, text: string, replyMarkup?: any, botToken: string = BOT_USER_TOKEN) {
  const url = `https://api.telegram.org/bot${botToken}/sendMessage`;
  const body: any = { chat_id: chatId, text: text, parse_mode: 'HTML' };
  if (replyMarkup) body.reply_markup = replyMarkup;
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return await res.json();
}

async function sendInvoiceMessage(chatId: number, text: string, replyMarkup?: any) {
  const url = `https://api.telegram.org/bot${BOT_INVOICE_TOKEN}/sendMessage`;
  const body: any = { chat_id: chatId, text: text, parse_mode: 'HTML' };
  if (replyMarkup) body.reply_markup = replyMarkup;
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return await res.json();
}

async function _sendPhoto(chatId: number, photo: string, caption: string, replyMarkup?: any, botToken: string = BOT_USER_TOKEN) {
  const url = `https://api.telegram.org/bot${botToken}/sendPhoto`;
  const body: any = { chat_id: chatId, photo, caption, parse_mode: 'HTML' };
  if (replyMarkup) body.reply_markup = replyMarkup;
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return await res.json();
}

async function _editMessageText(chatId: number, messageId: number, text: string, replyMarkup?: any, botToken: string = BOT_USER_TOKEN) {
  const url = `https://api.telegram.org/bot${botToken}/editMessageText`;
  const body: any = { chat_id: chatId, message_id: messageId, text: text, parse_mode: 'HTML' };
  if (replyMarkup) body.reply_markup = replyMarkup;
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return await res.json();
}

// Helper untuk ngedit pesan bot invoice
async function editInvoiceMessageText(chatId: number, messageId: number, text: string, replyMarkup?: any) {
  const url = `https://api.telegram.org/bot${BOT_INVOICE_TOKEN}/editMessageText`;
  const body: any = { chat_id: chatId, message_id: messageId, text: text, parse_mode: 'HTML' };
  if (replyMarkup) body.reply_markup = replyMarkup;
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return await res.json();
}

// --- RENDER LOGIC ---
async function _renderCatalog(chatId: number, messageId?: number, filterInStock: boolean = false, isBotCabang: boolean = false, botToken: string = BOT_USER_TOKEN) {
  const productsData = await redis.get('autoorder_products');
  let products = safeJsonParse<Product[]>(productsData, []);
  
  if (isBotCabang) {
    products = products.filter((p: any) => p.isActiveBot2 !== false);
  }

  let displayedProducts = products;
  const hasOutOfStock = products.some((p: any) => getProductStock(p, products) === 0);
  
  if (filterInStock) {
    displayedProducts = products.filter((p: any) => getProductStock(p, products) > 0);
  }

  let catalogMarkup: any = undefined;
  if (filterInStock) {
    const rows = displayedProducts.map((p: any) => {
      const currentStock = getProductStock(p, products);
      return [{ text: `${p.name || 'Produk'} (Stok: ${currentStock})`, callback_data: `select_prod:${p.id}:1` }];
    });
    if (rows.length === 0 && hasOutOfStock) {
      rows.push([{ text: '🔔 Set Notifikasi Restock', callback_data: 'show_restock_list' }]);
    }
    if (rows.length > 0) {
      catalogMarkup = { inline_keyboard: rows };
    }
  } else if (hasOutOfStock) {
    catalogMarkup = {
      inline_keyboard: [[{ text: '🔔 Set Notifikasi Restock', callback_data: 'show_restock_list' }]]
    };
  }
  
  let catalogText = filterInStock
    ? `✴️ <b>list available products</b>\n____\n\n`
    : `✴️ <b>list all product</b>\n____\n\n`;
  if (displayedProducts.length > 0) {
    displayedProducts.forEach((p: any) => {
      const currentStock = getProductStock(p, products);
      const finalPrice = isBotCabang ? (p.priceBot2 || p.price || 0) : (p.price || 0);

      let stockIndicator = '';
      if (currentStock > 1) {
        stockIndicator = `<tg-emoji emoji-id="5253795715217385563">🟢</tg-emoji> `; 
      } else if (currentStock === 1) {
        stockIndicator = `<tg-emoji emoji-id="5431446274228379345">🟡</tg-emoji> `; 
      }

      catalogText += `⤷ <b>${p.name}</b>\n`;
      catalogText += `price: Rp ${Number(finalPrice).toLocaleString('id-ID')}\n`;
      catalogText += `stock : ${stockIndicator}${currentStock} avail\n\n`;
    });
    if (filterInStock) {
      catalogText += `pilih produk untuk melihat deskripsi dan membeli:`;
    } else {
      catalogText = catalogText.trimEnd();
    }
  } else {
    catalogText += `Saat ini belum ada produk yang tersedia di kategori ini.`;
  }

  if (messageId) {
    await _editMessageText(chatId, messageId, catalogText, catalogMarkup, botToken);
  } else {
    await _sendMessage(chatId, catalogText, catalogMarkup, botToken);
  }
}

async function _renderRestockMenu(chatId: number, messageId: number, isBotCabang: boolean = false, botTag: string = 'main', botToken: string = BOT_USER_TOKEN) {
  const productsData = await redis.get('autoorder_products');
  let products = safeJsonParse<Product[]>(productsData, []);

  if (isBotCabang) {
    products = products.filter((p: any) => p.isActiveBot2 !== false);
  }

  const outOfStockProducts = products.filter((p: any) => getProductStock(p, products) === 0);

  if (outOfStockProducts.length === 0) {
    await _editMessageText(
      chatId,
      messageId,
      `✅ Semua produk saat ini sedang tersedia! Silakan cek menu <b>STOK</b> untuk melakukan pembelian.`,
      { inline_keyboard: [[{ text: '🔙 Kembali ke List Produk', callback_data: 'show_list' }]] },
      botToken
    );
    return;
  }

  const subChecks = await Promise.all(
    outOfStockProducts.map((p: any) => redis.sismember(`restock_subs:${botTag}:${p.id}`, String(chatId)))
  );

  const inline_keyboard = outOfStockProducts.map((p: any, idx: number) => {
    const isSubbed = Boolean(subChecks[idx]);
    return [{
      text: isSubbed ? `✅ ${p.name} <notif set>` : `🔔 ${p.name}`,
      callback_data: `ask_restock:${p.id}`
    }];
  });

  inline_keyboard.push([{ text: '🔙 Kembali ke List Produk', callback_data: 'show_list' }]);

  const text = `📬 <b>NOTIFIKASI</b>\n\nPilih produk yang sedang kosong di bawah ini untuk mengabari kamu otomatis saat produk tersedia atau pilih kembali produk untuk mengedit notifikasi:`;
  await _editMessageText(chatId, messageId, text, { inline_keyboard }, botToken);
}

async function _renderConfirmation(chatId: number, messageId: number, productId: string, qty: number, isBotCabang: boolean = false, botToken: string = BOT_USER_TOKEN) {
  const productsData = await redis.get('autoorder_products');
  let products = safeJsonParse<Product[]>(productsData, []);

  const product = products.find((p: any) => String(p.id) === String(productId));

  if (!product) { await _editMessageText(chatId, messageId, "❌ Produk tidak ditemukan.", undefined, botToken); return; }

  const totalStock = getProductStock(product, products);
  
  const finalPrice = isBotCabang ? (product.priceBot2 || product.price || 0) : (product.price || 0);
  const totalPrice = finalPrice * qty;

  let text = `🧾 <b>KONFIRMASI PESANAN</b>\n\nProduk: <b>${product.name}</b>\nStok Tersedia: <b>${totalStock} unit</b>\nJumlah Beli: <b>${qty} unit</b>\nTotal Harga: <b>Rp ${totalPrice.toLocaleString('id-ID')}</b>`;
  if (product.description && product.description.trim() !== '') text += `\n\nDeskripsi:\n${product.description}`;
  else if (product.snk && product.snk.trim() !== '') text += `\n\nDeskripsi:\n${product.snk}`;

  const inline_keyboard: any[] = [];
  inline_keyboard.push([{ text: '➖', callback_data: `change_qty:${product.id}:${Math.max(1, qty - 1)}` }, { text: `${qty}`, callback_data: 'noop' }, { text: '➕', callback_data: `change_qty:${product.id}:${Math.min(totalStock > 0 ? totalStock : 1, qty + 1)}` }]);
  
  if (totalStock >= qty && totalStock > 0) {
    inline_keyboard.push([{ text: 'Lanjutkan Pembayaran', callback_data: `continue_pay:${product.id}:${qty}` }]);
  } else {
    inline_keyboard.push([{ text: '❌ Stok Tidak Cukup', callback_data: 'noop' }]);
    if (totalStock === 0) {
      inline_keyboard.push([{ text: '🔔 Kabari Jika Restock', callback_data: `ask_restock:${product.id}` }]);
    }
  }
  
  inline_keyboard.push([{ text: '🔙 Kembali', callback_data: 'show_stok' }]);

  await _editMessageText(chatId, messageId, text, { inline_keyboard }, botToken);
}

// --- MAIN WEBHOOK ---
export async function POST(req: Request) {
  try {
    const url = new URL(req.url);
    const IS_BOT_CABANG = url.searchParams.get('bot') === 'cabang';
    const BOT_TAG = IS_BOT_CABANG ? 'cabang' : 'main';
    const ACTIVE_BOT_TOKEN = IS_BOT_CABANG ? BOT_CABANG_TOKEN : BOT_USER_TOKEN;

    const sendMessage = (chatId: number, text: string, replyMarkup?: any, token: string = ACTIVE_BOT_TOKEN) => _sendMessage(chatId, text, replyMarkup, token);
    const sendPhoto = (chatId: number, photo: string, caption: string, replyMarkup?: any, token: string = ACTIVE_BOT_TOKEN) => _sendPhoto(chatId, photo, caption, replyMarkup, token);
    const editMessageText = (chatId: number, messageId: number, text: string, replyMarkup?: any, token: string = ACTIVE_BOT_TOKEN) => _editMessageText(chatId, messageId, text, replyMarkup, token);
    const renderCatalog = (chatId: number, messageId?: number, filterInStock: boolean = false) => _renderCatalog(chatId, messageId, filterInStock, IS_BOT_CABANG, ACTIVE_BOT_TOKEN);
    const renderRestockMenu = (chatId: number, messageId: number) => _renderRestockMenu(chatId, messageId, IS_BOT_CABANG, BOT_TAG, ACTIVE_BOT_TOKEN);
    const renderConfirmation = (chatId: number, messageId: number, productId: string, qty: number) => _renderConfirmation(chatId, messageId, productId, qty, IS_BOT_CABANG, ACTIVE_BOT_TOKEN);

    const body = await req.json();

    // Cegah Telegram webhook retry memproses update_id yang sama dua kali
    if (body?.update_id !== undefined) {
      const isNewUpdate = await redis.set(`tg_upd:${BOT_TAG}:${body.update_id}`, '1', { nx: true, ex: 3600 });
      if (!isNewUpdate) {
        return NextResponse.json({ ok: true });
      }
    }

    if (body.callback_query) {
      const { message, data } = body.callback_query;
      const chatId = message.chat.id;
      const messageId = message.message_id;

      if (data === 'noop') return NextResponse.json({ ok: true });
      if (data === 'cancel_pm') { await redis.del(`session:${chatId}`); await editMessageText(chatId, messageId, "Batal mengirim pesan ke user"); return NextResponse.json({ ok: true }); }
      
      if (data === 'show_list') { await renderCatalog(chatId, messageId, false); return NextResponse.json({ ok: true }); }
      if (data === 'show_stok') { await renderCatalog(chatId, messageId, true); return NextResponse.json({ ok: true }); }
      if (data === 'show_restock_list') { await renderRestockMenu(chatId, messageId); return NextResponse.json({ ok: true }); }

      if (data.startsWith('ask_restock:')) {
        const productId = data.split(':')[1];
        const productsData = await redis.get('autoorder_products');
        const products = safeJsonParse<Product[]>(productsData, []);
        const product = products.find((p: any) => String(p.id) === String(productId));

        if (!product) {
          await editMessageText(chatId, messageId, "❌ Produk tidak ditemukan.", {
            inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'show_restock_list' }]]
          });
          return NextResponse.json({ ok: true });
        }

        const currentStock = getProductStock(product, products);
        if (currentStock > 0) {
          await editMessageText(
            chatId,
            messageId,
            `✅ Produk <b>${product.name}</b> sudah tersedia (Stok: ${currentStock})! Silakan klik menu <b>STOK</b> untuk melakukan pembelian.`,
            { inline_keyboard: [[{ text: '🔙 Kembali ke List Produk', callback_data: 'show_list' }]] }
          );
          return NextResponse.json({ ok: true });
        }

        const isSubbed = Boolean(await redis.sismember(`restock_subs:${BOT_TAG}:${product.id}`, String(chatId)));
        if (isSubbed) {
          await editMessageText(
            chatId,
            messageId,
            `🔔 <b>STATUS NOTIFIKASI</b>\n\nproduk: <b>${product.name}</b>\n\nkamu sudah set notifikasi restock untuk produk ini, mau mengubahnya?`,
            {
              inline_keyboard: [
                [{ text: '🔕 BATALKAN NOTIFIKASI', callback_data: `unsub_restock:${product.id}` }],
                [{ text: '🔙 KEMBALI', callback_data: 'show_restock_list' }]
              ]
            }
          );
        } else {
          await editMessageText(
            chatId,
            messageId,
            `🔔 <b>KONFIRMASI NOTIFIKASI</b>\n\nproduct: <b>${product.name}</b>\n\ningin dikabari otomatis begitu admin restock produk berikut?`,
            {
              inline_keyboard: [
                [{ text: 'SET NOTIFIKASI RESTOCK', callback_data: `confirm_restock:${product.id}` }],
                [{ text: '🔙 KEMBALI', callback_data: 'show_restock_list' }]
              ]
            }
          );
        }
        return NextResponse.json({ ok: true });
      }

      if (data.startsWith('confirm_restock:')) {
        const productId = data.split(':')[1];
        const productsData = await redis.get('autoorder_products');
        const products = safeJsonParse<Product[]>(productsData, []);
        const product = products.find((p: any) => String(p.id) === String(productId));

        if (!product) {
          await editMessageText(chatId, messageId, "❌ Produk tidak ditemukan.", {
            inline_keyboard: [[{ text: '🔙 Kembali', callback_data: 'show_restock_list' }]]
          });
          return NextResponse.json({ ok: true });
        }

        await redis.sadd(`restock_subs:${BOT_TAG}:${product.id}`, String(chatId));
        if (ACTIVE_BOT_TOKEN) {
          await redis.set(`restock_bot_token:${BOT_TAG}`, ACTIVE_BOT_TOKEN);
        }

        await editMessageText(
          chatId,
          messageId,
          `✅ <b>BERHASIL SET NOTIFIKASI RESTOCK</b>\n\nKamu akan otomatis menerima notigikasi begitu <b>${product.name}</b> restock. Tunggu yaa`,
          {
            inline_keyboard: [
              [{ text: '🔔 Pilih Produk Lain', callback_data: 'show_restock_list' }],
              [{ text: '🔙 Kembali ke List Produk', callback_data: 'show_list' }]
            ]
          }
        );
        return NextResponse.json({ ok: true });
      }

      if (data.startsWith('unsub_restock:')) {
        const productId = data.split(':')[1];
        const productsData = await redis.get('autoorder_products');
        const products = safeJsonParse<Product[]>(productsData, []);
        const product = products.find((p: any) => String(p.id) === String(productId));

        await redis.srem(`restock_subs:${BOT_TAG}:${productId}`, String(chatId));

        await editMessageText(
          chatId,
          messageId,
          `🔕 Notifikasi restock untuk <b>${product?.name || 'produk ini'}</b> telah dibatalkan.`,
          {
            inline_keyboard: [
              [{ text: '🔔 Pilih Produk Lain', callback_data: 'show_restock_list' }],
              [{ text: '🔙 Kembali ke List Produk', callback_data: 'show_list' }]
            ]
          }
        );
        return NextResponse.json({ ok: true });
      }
      
      if (data.startsWith('select_prod:') || data.startsWith('change_qty:')) { 
        const parts = data.split(':'); 
        await renderConfirmation(chatId, messageId, parts[1], parseInt(parts[2] || '1', 10)); 
        return NextResponse.json({ ok: true }); 
      }

      if (data.startsWith('continue_pay:')) {
        const parts = data.split(':');
        const productId = parts[1];
        const qty = parseInt(parts[2] || '1', 10);

        const productsData = await redis.get('autoorder_products');
        let products = safeJsonParse<Product[]>(productsData, []);
        let product = products.find((p) => String(p.id) === String(productId));

        if (!product) {
          await editMessageText(chatId, messageId, "❌ Produk tidak ditemukan.");
          return NextResponse.json({ ok: true });
        }

        const finalPrice = IS_BOT_CABANG ? (product.priceBot2 || product.price || 0) : (product.price || 0);
        const totalPrice = finalPrice * qty;
        const text = `🧾 <b>Rincian Pesanan</b>\n\nProduk: <b>${product.name}</b>\nKuantitas: <b>${qty} unit</b>\nTotal Harga: <b>Rp ${totalPrice.toLocaleString('id-ID')}</b>\n\nSilakan klik tombol QRIS di bawah ini untuk menghasilkan kode pembayaran.`;

        const inline_keyboard = [
          [{ text: 'QRIS', callback_data: `pay_qris:${product.id}:${qty}` }],
          [{ text: '🔙 Kembali', callback_data: `change_qty:${product.id}:${qty}` }]
        ];

        await editMessageText(chatId, messageId, text, { inline_keyboard });
        return NextResponse.json({ ok: true });
      }

      // --- LOGIC BARU: BATALKAN PESANAN (KEMBALIKAN KE LIST REDIS) ---
      if (data.startsWith('cancel_order:')) {
        const orderId = data.split(':')[1];
        const lockKey = `lock:cancel:${orderId}`;
        const isLocked = await redis.set(lockKey, 'LOCKED', { nx: true, ex: 10 });
        if (!isLocked) return NextResponse.json({ ok: true });

        try {
          const orderStr = await redis.get(`order:${orderId}`);
          if (!orderStr) {
             await editMessageText(chatId, messageId, "❌ Pesanan tidak ditemukan.");
             return NextResponse.json({ ok: true });
          }
          const order = safeJsonParse<any>(orderStr, null);
          if (!order || order.status !== 'PENDING') {
              return NextResponse.json({ ok: true }); 
          }

          const productsData = await redis.get('autoorder_products');
          let products = safeJsonParse<Product[]>(productsData, []);
          let product = products.find((p) => String(p.id) === String(order.productId));
          let targetProduct = product && product.masterId ? products.find((p) => String(p.id) === String(product.masterId)) : product;

          // Mengembalikan stok pakai LPUSH biar antreannya di depan lagi
          if (targetProduct && order.heldStockItems && order.heldStockItems.length > 0) {
             const inventoryKey = `inventory:${targetProduct.id}`;
             for (const item of order.heldStockItems.reverse()) {
                 await redis.lpush(inventoryKey, JSON.stringify(item));
             }
             // Update angka stok display
             targetProduct.stock = await redis.llen(inventoryKey);
             targetProduct.stocks = []; // Bersihkan cache array lama
             await redis.set('autoorder_products', JSON.stringify(products));
          }

          if (order.totalPrice) {
            await redis.del(`pending_amount:${order.totalPrice}`);
          }

          order.status = 'EXPIRED';
          await redis.set(`order:${orderId}`, JSON.stringify(order));

          await fetch(`https://api.telegram.org/bot${ACTIVE_BOT_TOKEN}/deleteMessage`, {
              method: 'POST',
              headers: {'Content-Type': 'application/json'},
              body: JSON.stringify({ chat_id: chatId, message_id: messageId })
          });

          const expiredMsg = `KAMU MEMBATALKAN PESANAN\nRef ID: <code>${orderId}</code>\n\nKamu tidak lagi dapat membayar tagihan ini. Jika Kamu ingin membeli, silahkan lakukan pembelian ulang.`;
          await sendMessage(chatId, expiredMsg);

          if (order.pendingInvoiceMsgId) {
              const adminCancelMsg = `<b>PESANAN DIBATALKAN</b>\n\n<b>REF:</b> ${orderId}\n\n🛍️ <b>Rincian Produk</b>\nNama: ${product?.name || '-'}\nKuantitas: ${order.qty}\nSKU: ${order.skuId}\nHarga: Rp ${Number(order.price).toLocaleString('id-ID')}\nTotal Harga: Rp ${Number(order.totalPrice).toLocaleString('id-ID')}\nMetode Pembayaran: QRIS\n\n👤 <b>Rincian Pembeli</b>\nId telegram: <code>${order.buyerUsername?.replace('tg_', '')}</code>\nUsername: ${order.username ? '@'+order.username : '-'}\nNama: ${order.buyerName || '-'}\nEmail: ${order.buyerEmail || '-'}\nNomor Whatsapp: ${order.buyerWa || '-'}`;
              await editInvoiceMessageText(ADMIN_IDS[0], order.pendingInvoiceMsgId, adminCancelMsg);
          }
        } finally {
          await redis.del(lockKey);
        }
        return NextResponse.json({ ok: true });
      }

      // --- LOGIC BARU: BATALKAN PESANAN DARI SISI ADMIN (BOT INVOICE) ---
      if (data.startsWith('admin_cancel:')) {
        const orderId = data.split(':')[1];
        const lockKey = `lock:cancel:${orderId}`;
        const isLocked = await redis.set(lockKey, 'LOCKED', { nx: true, ex: 10 });
        if (!isLocked) return NextResponse.json({ ok: true });

        try {
          const orderStr = await redis.get(`order:${orderId}`);
          if (!orderStr) {
             await editInvoiceMessageText(chatId, messageId, "❌ Pesanan tidak ditemukan.");
             return NextResponse.json({ ok: true });
          }
          const order = safeJsonParse<any>(orderStr, null);
          
          if (!order || order.status !== 'PENDING') {
              await editInvoiceMessageText(chatId, messageId, "❌ Pesanan sudah tidak dapat dibatalkan (sudah expired/dibayar).");
              return NextResponse.json({ ok: true }); 
          }

          const productsData = await redis.get('autoorder_products');
          let products = safeJsonParse<Product[]>(productsData, []);
          let product = products.find((p) => String(p.id) === String(order.productId));
          let targetProduct = product && product.masterId ? products.find((p) => String(p.id) === String(product.masterId)) : product;

          if (targetProduct && order.heldStockItems && order.heldStockItems.length > 0) {
             const inventoryKey = `inventory:${targetProduct.id}`;
             for (const item of order.heldStockItems.reverse()) {
                 await redis.lpush(inventoryKey, JSON.stringify(item));
             }
             targetProduct.stock = await redis.llen(inventoryKey);
             targetProduct.stocks = []; 
             await redis.set('autoorder_products', JSON.stringify(products));
          }

          if (order.totalPrice) {
            await redis.del(`pending_amount:${order.totalPrice}`);
          }

          order.status = 'EXPIRED';
          await redis.set(`order:${orderId}`, JSON.stringify(order));

          const orderBotToken = order.botToken || ACTIVE_BOT_TOKEN;

          if (order.chatId && order.qrisMsgId) {
              await fetch(`https://api.telegram.org/bot${orderBotToken}/deleteMessage`, {
                  method: 'POST',
                  headers: {'Content-Type': 'application/json'},
                  body: JSON.stringify({ chat_id: order.chatId, message_id: order.qrisMsgId })
              });
          }

          if (order.chatId) {
              const expiredMsg = `PESANAN DIBATALKAN\nRef ID: <code>${orderId}</code>\n\nKamu tidak lagi dapat membayar tagihan ini. Jika Kamu ingin membeli, silahkan lakukan pembelian ulang.\n\n(n.) Uang akan dikembalikan dan biaya akan dipotong oleh developer sesuai kebijakan jika Kamu tetap membayar tagihan yang sudah kedaluwarsa.`;
              await sendMessage(order.chatId, expiredMsg, undefined, orderBotToken);
          }

          const adminCancelMsg = `<b>PESANAN DIBATALKAN (OLEH ADMIN)</b>\n\n<b>REF:</b> ${orderId}\n\n🛍️ <b>Rincian Produk</b>\nNama: ${product?.name || '-'}\nKuantitas: ${order.qty}\nSKU: ${order.skuId}\nHarga: Rp ${Number(order.price).toLocaleString('id-ID')}\nTotal Harga: Rp ${Number(order.totalPrice).toLocaleString('id-ID')}\nMetode Pembayaran: QRIS\n\n👤 <b>Rincian Pembeli</b>\nId telegram: <code>${order.buyerUsername?.replace('tg_', '')}</code>\nUsername: ${order.username ? '@'+order.username : '-'}\nNama: ${order.buyerName || '-'}\nEmail: ${order.buyerEmail || '-'}\nNomor Whatsapp: ${order.buyerWa || '-'}`;
          
          await editInvoiceMessageText(chatId, messageId, adminCancelMsg);
          
        } finally {
          await redis.del(lockKey);
        }
        return NextResponse.json({ ok: true });
      }

      if (data === 'reply_to_admin') {
        await redis.set(`session:${chatId}`, JSON.stringify({ step: 'WAITING_PM' }));
        await sendMessage(chatId, "Silakan ketik balasan untuk Admin:\n(Bisa berupa teks atau 1 gambar)", { inline_keyboard: [[{ text: '❌ Batal', callback_data: 'cancel_pm' }]] });
        return NextResponse.json({ ok: true });
      }

      if (data.startsWith('reply_pm:')) {
        const targetUserId = data.split(':')[1];
        await redis.set(`session:${chatId}`, JSON.stringify({ step: 'ADMIN_REPLY', target: targetUserId }));
        await sendMessage(chatId, `Silakan ketik pesan balasan untuk ID <code>${targetUserId}</code>:\n(Bisa berupa teks atau 1 gambar)`, { inline_keyboard: [[{ text: '❌ Batalkan Balasan', callback_data: 'cancel_pm' }]] });
        return NextResponse.json({ ok: true });
      }

      if (data.startsWith('confirm_chatuser:')) {
        if (!ADMIN_IDS.includes(chatId)) return NextResponse.json({ ok: true });
        const targetUserId = data.split(':')[1];
        await redis.set(`session:${chatId}`, JSON.stringify({ step: 'ADMIN_CHAT_USER', target: targetUserId }));
        await editMessageText(chatId, messageId, `Silakan ketik pesan untuk user ID <code>${targetUserId}</code>:\n(Bisa berupa teks atau 1 gambar + caption)`, { inline_keyboard: [[{ text: '❌ Batal', callback_data: 'cancel_pm' }]] });
        return NextResponse.json({ ok: true });
      }

      // --- LOGIC BARU: PAY QRIS (MENGUNCI AKUN MENGGUNAKAN LPOP) ---
      if (data.startsWith('pay_qris:')) {
        const parts = data.split(':');
        const productId = parts[1];
        const qty = parseInt(parts[2] || '1', 10);
        
        const lockKey = `lock:checkout:${productId}`;
        const isLocked = await redis.set(lockKey, 'LOCKED', { nx: true, ex: 10 });
        
        if (!isLocked) {
          await editMessageText(chatId, messageId, `⏳ Sistem sedang memproses pesanan lain untuk produk ini. Silakan coba klik bayar lagi dalam 5-10 detik.`, {
            inline_keyboard: [[{ text: '🔄 Coba Bayar Lagi', callback_data: data }]]
          });
          return NextResponse.json({ ok: true });
        }

        try {
          const productsData = await redis.get('autoorder_products');
          let products = safeJsonParse<Product[]>(productsData, []);
          let product = products.find((p) => String(p.id) === String(productId));
          let targetProduct = product && product.masterId ? products.find((p) => String(p.id) === String(product.masterId)) : product;

          if (!product || !targetProduct) { 
            await editMessageText(chatId, messageId, `❌ Mohon maaf, produk tidak ditemukan.`); 
            return NextResponse.json({ ok: true }); 
          }

          await editMessageText(chatId, messageId, `⏳ Sedang memproses tagihan <b>${product.name}</b> (${qty} unit)...`);

          // ---> PENGAMBILAN AKUN SECARA ATOMIC <---
          const inventoryKey = `inventory:${targetProduct.id}`;
          const heldStockItems: any[] = [];

          for (let i = 0; i < qty; i++) {
              const accData = await redis.lpop(inventoryKey);
              if (accData) {
                  const parsed = safeJsonParse<any>(accData, null);
                  if (parsed && parsed.accountData) {
                      heldStockItems.push(parsed);
                  } else {
                      heldStockItems.push({ sku: targetProduct.id, accountData: accData });
                  }
              }
          }

          // Cek apakah dapet sesuai jumlah order?
          if (heldStockItems.length < qty) {
              // GAGAL! Balikin akun yang sempet keambil ke Redis
              for (const item of heldStockItems.reverse()) {
                  await redis.lpush(inventoryKey, JSON.stringify(item));
              }
              await editMessageText(chatId, messageId, `❌ Mohon maaf, sisa stok tidak mencukupi untuk order ini.`);
              return NextResponse.json({ ok: true });
          }

          const heldAccounts = heldStockItems.map((item) => item.accountData);
          const skuIds = heldStockItems.map((item) => item.sku);

          // Update display stok di autoorder_products
          targetProduct.stock = await redis.llen(inventoryKey);
          targetProduct.stocks = []; // Hapus format array lama biar ga berat
          await redis.set('autoorder_products', JSON.stringify(products));

          const orderId = 'ACH-' + Math.random().toString(36).substring(2, 8).toUpperCase() + Date.now().toString().slice(-4);
          
          if (ADMIN_IDS.includes(chatId)) {
            const snkTemplate = product.snk;
            const assignedAccount = heldAccounts.join('\n---\n');
            let fullResult = snkTemplate && snkTemplate.includes('{produk}') 
              ? snkTemplate.replace('{produk}', assignedAccount) 
              : `AKUN:\n${assignedAccount}\n\n${snkTemplate || ''}`;

            await sendMessage(chatId, `${fullResult}`);
            
            const adminNotifyMsg = `📦 <b>DIAMBIL OLEH ADMIN</b>\n\n🧾 <b>Rincian Produk</b>\nnama: ${product.name}\nkuantitas: ${qty}\nsku: ${skuIds.join(', ')}\n\n👤 <b>Admin</b>\nid telegram: <code>${chatId}</code>\nusername: @${message.chat.username || '-'}\n\n🔑 <b>Data Akun:</b>\n<code>${assignedAccount}</code>`;

            await sendInvoiceMessage(ADMIN_IDS[0], adminNotifyMsg);

            if (targetProduct.stock === 1) {
              const lowStockMsg = `⚠️ LOW STOCK\n\nproduk dibawah hampir habis.\nproduk: ${targetProduct.name}\nstock tersisa: 1`;
              await sendInvoiceMessage(ADMIN_IDS[0], lowStockMsg);
            } else if (targetProduct.stock === 0) {
              const outOfStockMsg = `❗ OUT OF STOCK\n\nproduk dibawah habis.\nproduk: ${targetProduct.name}`;
              await sendInvoiceMessage(ADMIN_IDS[0], outOfStockMsg);
            }
            
            await fetch(`https://api.telegram.org/bot${ACTIVE_BOT_TOKEN}/deleteMessage`, { 
                method: 'POST', 
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({ chat_id: chatId, message_id: messageId }) 
            });
            return NextResponse.json({ ok: true });
          }

          const finalPrice = IS_BOT_CABANG ? (product.priceBot2 || product.price || 0) : (product.price || 0);
          const baseAmount = finalPrice * qty;

          // Generate kode unik 3 digit yang belum dipakai transaksi pending lain
          let finalAmount = 0;
          for (let attempt = 0; attempt < 20; attempt++) {
            const uniqueCode = Math.floor(Math.random() * 200) + 1;
            const candidate = baseAmount + uniqueCode;
            const reserved = await redis.set(`pending_amount:${candidate}`, orderId, { nx: true, ex: 660 });
            if (reserved) {
              finalAmount = candidate;
              break;
            }
          }

          if (!finalAmount) {
            for (const item of heldStockItems.reverse()) {
                await redis.lpush(inventoryKey, JSON.stringify(item));
            }
            targetProduct.stock = await redis.llen(inventoryKey);
            await redis.set('autoorder_products', JSON.stringify(products));

            await editMessageText(chatId, messageId, `❌ Gagal membuat kode pembayaran unik. Silakan coba lagi.`);
            return NextResponse.json({ ok: true });
          }

          let qrisImg = STATIC_QRIS_IMAGE_URL;
          if (STATIC_QRIS_DATA) {
            const dynamicQr = generateDynamicQris(STATIC_QRIS_DATA, finalAmount);
            qrisImg = `https://api.qrserver.com/v1/create-qr-code/?size=400x400&data=${encodeURIComponent(dynamicQr)}`;
          }

          if (!qrisImg) {
            await redis.del(`pending_amount:${finalAmount}`);
            for (const item of heldStockItems.reverse()) {
                await redis.lpush(inventoryKey, JSON.stringify(item));
            }
            targetProduct.stock = await redis.llen(inventoryKey);
            await redis.set('autoorder_products', JSON.stringify(products));

            await editMessageText(chatId, messageId, `❌ QRIS belum dikonfigurasi oleh admin.`);
            return NextResponse.json({ ok: true });
          }

          const userStr = await redis.get(`user:${chatId}`);
          const userDetail = safeJsonParse(userStr, { name: '-', email: '-', wa: '-' });

          const pendingOrderData = { 
            orderId, 
            productId: product.id, 
            qty, 
            price: finalPrice, 
            totalPrice: finalAmount, 
            buyerEmail: userDetail.email || '-', 
            buyerUsername: `tg_${chatId}`, 
            platform: 'telegram', 
            status: 'PENDING', 
            createdAt: new Date().toISOString()
          };
          
          const pad = (n: number) => n.toString().padStart(2, '0');
          const expireDate = new Date(Date.now() + 10 * 60000 + 7 * 3600000); 
          const expireTimeStr = `${pad(expireDate.getUTCDate())}/${pad(expireDate.getUTCMonth()+1)}/${expireDate.getUTCFullYear()} ${pad(expireDate.getUTCHours())}:${pad(expireDate.getUTCMinutes())} WIB`;
          
          const qrisCaption = `Menunggu Pembayaran\n\nsilahkan bayar tagihan ini pada metode pembayaran yang mendukung QRIS\n\nProduk: <b>${product.name}</b>\nKuantitas: <b>${qty} unit</b>\nTotal Bayar: <b>Rp ${Number(finalAmount).toLocaleString('id-ID')}</b>\n\nRef ID: ${orderId}\nKadaluarsa pada: ${expireTimeStr}`;
          const qrisMarkup = { inline_keyboard: [[{ text: 'Batalkan', callback_data: `cancel_order:${orderId}` }]] };

          await fetch(`https://api.telegram.org/bot${ACTIVE_BOT_TOKEN}/deleteMessage`, { method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({ chat_id: chatId, message_id: messageId }) });
          
          let qrisMsgRes = await sendPhoto(chatId, qrisImg, qrisCaption, qrisMarkup);
          if (!qrisMsgRes.ok) {
            const fallbackCaption = `${qrisCaption}\n\n🔗 <a href="${qrisImg}">Klik untuk Buka QRIS</a>`;
            qrisMsgRes = await sendMessage(chatId, fallbackCaption, qrisMarkup);
          }
          
          const pendingMsg = `⏳ <b>PESANAN PENDING</b>\n\n<b>REF:</b> ${orderId}\n\n🛍️ <b>Rincian Produk</b>\nNama: ${product.name}\nKuantitas: ${qty}\nSKU: ${skuIds.join(', ')}\nHarga: Rp ${Number(finalPrice).toLocaleString('id-ID')}\nTotal Harga: Rp ${Number(finalAmount).toLocaleString('id-ID')}\nMetode Pembayaran: QRIS\n\n👤 <b>Rincian Pembeli</b>\nId telegram: <code>${chatId}</code>\nUsername: ${message.chat.username ? '@'+message.chat.username : '-'}\nNama: ${userDetail.name}\nEmail: ${userDetail.email}\nNomor Whatsapp: ${userDetail.wa}`;
          
          const adminCancelMarkup = { inline_keyboard: [[{ text: '❌ Batalkan Pesanan', callback_data: `admin_cancel:${orderId}` }]] };
          const invRes = await sendInvoiceMessage(ADMIN_IDS[0], pendingMsg, adminCancelMarkup);
          
          await redis.set(`order:${orderId}`, JSON.stringify({ 
            ...pendingOrderData, 
            heldAccount: heldAccounts.join('\n---\n'), 
            skuId: skuIds.join(', '), 
            heldStockItems: heldStockItems,
            pendingInvoiceMsgId: invRes.result?.message_id,
            qrisMsgId: qrisMsgRes.result?.message_id,
            buyerName: userDetail.name,
            buyerWa: userDetail.wa,
            username: message.chat.username,
            snk: product.snk,
            notes: product.notes,
            chatId: chatId,
            botToken: ACTIVE_BOT_TOKEN
          }));
          
          const domain = process.env.NEXT_PUBLIC_APP_URL || 'https://spideyy.site'; 
          
          try {
            await qstash.publishJSON({
              url: `${domain}/api/expire`,
              body: { 
                orderId: orderId,
                chatId: chatId 
              },
              delay: 600, // delay 10 menit (600 detik)
            });
          } catch (qErr: any) {
            console.error('[QSTASH PUBLISH ERROR]', qErr?.message || qErr);
          }

        } finally {
          await redis.del(lockKey);
        }
      }
      return NextResponse.json({ ok: true });
    }

    if (body.message) {
      const chatId = body.message.chat.id;
      const text = body.message.text ? body.message.text.trim() : '';
      const textUpper = text.toUpperCase();
      
      const mainKeyboard = { keyboard: [[{ text: 'START' }, { text: 'LIST PRODUK' }, { text: 'STOK' }], [{ text: 'CHAT ADMIN' }]], resize_keyboard: true, persistent: true };

      if (textUpper === '/CANCEL' && ADMIN_IDS.includes(chatId)) {
        await redis.set(`broadcast:cancel:${BOT_TAG}`, '1', { ex: 300 });
        await redis.del(`session:${chatId}`);
        await sendMessage(chatId, "Permintaan pembatalan diterima.");
        return NextResponse.json({ ok: true });
      }

      if (textUpper.startsWith('/CHATUSER') && ADMIN_IDS.includes(chatId)) {
        const parts = text.split(/\s+/);
        const rawTargetId = (parts[1] || '').replace(/^#/, '').trim();
        if (!rawTargetId || !/^\d+$/.test(rawTargetId)) {
          await sendMessage(chatId, "⚠️ Gunakan: <code>/chatuser</code> (userid)");
          return NextResponse.json({ ok: true });
        }

        const userStr = await redis.get(`user:${rawTargetId}`);
        const userDetail = safeJsonParse<any>(userStr, null);
        const userInfo = userDetail
          ? `Nama: <b>${userDetail.name || '-'}</b>\nEmail: ${userDetail.email || '-'}\nWA: ${userDetail.wa || '-'}`
          : `<i>Data pendaftaran tidak ditemukan di Redis (tetap bisa dicoba kirim jika user pernah /start).</i>`;

        await sendMessage(
          chatId,
          `📩 <b>KONFIRMASI CHAT USER</b>\n\nTarget ID: <code>${rawTargetId}</code>\n${userInfo}\n\nLanjutkan kirim pesan ke user berikut?`,
          {
            inline_keyboard: [
              [{ text: '✅ Kirim Pesan', callback_data: `confirm_chatuser:${rawTargetId}` }],
              [{ text: 'Batal', callback_data: 'cancel_pm' }]
            ]
          }
        );
        return NextResponse.json({ ok: true });
      }

      if (textUpper === '/BROADCAST' && ADMIN_IDS.includes(chatId)) {
        if (!body.message.reply_to_message) {
          await sendMessage(chatId, "⚠️ Reply pesan broadcast.");
          return NextResponse.json({ ok: true });
        }

        const broadcastLockKey = `lock:broadcast:${BOT_TAG}`;
        const cancelKey = `broadcast:cancel:${BOT_TAG}`;
        const acquired = await redis.set(broadcastLockKey, '1', { nx: true, ex: 300 });
        if (!acquired) {
          await sendMessage(chatId, "⏳ Broadcast sebelumnya masih berjalan. Tunggu selesai atau ketik /cancel.");
          return NextResponse.json({ ok: true });
        }

        try {
          await redis.del(cancelKey);
          const rawUserList = safeJsonParse<number[]>(await redis.get('autoorder_user_list'), []);
          const userList = Array.from(new Set(rawUserList.filter((id) => Boolean(id))));
          const replyMsgId = body.message.reply_to_message.message_id;

          await sendMessage(chatId, `📢 Memulai broadcast ke <b>${userList.length}</b> pengguna...`);

          const BATCH_SIZE = 20;
          let sent = 0;
          let failed = 0;
          let cancelled = false;

          for (let i = 0; i < userList.length; i += BATCH_SIZE) {
            if (await redis.get(cancelKey)) {
              cancelled = true;
              break;
            }

            const batch = userList.slice(i, i + BATCH_SIZE);
            const results = await Promise.allSettled(
              batch.map(async (targetId) => {
                const res = await fetch(`https://api.telegram.org/bot${ACTIVE_BOT_TOKEN}/copyMessage`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    chat_id: targetId,
                    from_chat_id: chatId,
                    message_id: replyMsgId,
                  }),
                });
                const data = await res.json().catch(() => null);
                return Boolean(res.ok && data?.ok);
              })
            );

            for (const r of results) {
              if (r.status === 'fulfilled' && r.value) sent++;
              else failed++;
            }

            if (i + BATCH_SIZE < userList.length) {
              await new Promise((r) => setTimeout(r, 1000));
            }
          }

          if (cancelled) {
            await sendMessage(chatId, `🛑 Broadcast dihentikan.\nTerkirim: <b>${sent}</b> | Gagal: <b>${failed}</b> | Total: <b>${userList.length}</b>`);
          } else {
            await sendMessage(chatId, `✅ Broadcast selesai.\nTerkirim: <b>${sent}</b> | Gagal: <b>${failed}</b> | Total: <b>${userList.length}</b>`);
          }
        } finally {
          await redis.del(broadcastLockKey);
          await redis.del(cancelKey);
        }
        return NextResponse.json({ ok: true });
      }

      if (textUpper === '/START' || textUpper === 'START') {
        if (!body.message.chat.username) {
          await sendMessage(chatId, "⚠️ <b>Akses Ditolak</b>\n\nAkun Telegram Anda tidak memiliki <b>Username</b>. Silakan atur Username di pengaturan profil Telegram Anda terlebih dahulu agar dapat mendaftar.\n\nJika sudah diatur, ketik /start kembali.");
          return NextResponse.json({ ok: true });
        }
        
        await redis.del(`session:${chatId}`);
        
        const [isRegistered, userListRaw, totalTxRaw] = await Promise.all([
          redis.get(`user:${chatId}`),
          redis.get('autoorder_user_list'),
          redis.get('autoorder_total_tx')
        ]);
        
        if (!isRegistered) { 
          await redis.set(`session:${chatId}`, JSON.stringify({ step: 'REG_NAME' })); 
          await sendMessage(chatId, "Masukkan <b>Nama</b> Anda:"); 
        } else {
          const userObj = safeJsonParse<any>(isRegistered, {});
          const userName = userObj.name || body.message.chat.first_name || 'User';
          
          let botName = 'Bot Auto Order';
          try {
            const botInfoRes = await fetch(`https://api.telegram.org/bot${ACTIVE_BOT_TOKEN}/getMe`);
            const botInfo = await botInfoRes.json();
            if (botInfo.ok && botInfo.result.username) {
              botName = `@${botInfo.result.username}`;
            }
          } catch (e) {
            console.error('Gagal mengambil data bot');
          }

          const userList = safeJsonParse<number[]>(userListRaw, []);
          const totalUsers = userList.length;
          
          const totalTx = Number(totalTxRaw) || 0;
          
          const welcomeMsg = `Hi 👋 <b>${userName}</b> selamat datang di <b>${botName}</b>! kami menjual netflix indo strong no prank, kalo ga percaya bisa tanya ilham\n\n` +
            `👤 Total Pengguna Bot: <b>${totalUsers}</b>\n` +
            `🧾 Total Transaksi Bot: <b>${totalTx}</b>\n\n` +
            `Silakan pilih menu <b>STOK</b> untuk melakukan pembelian.\n` +
            `please enzoy!`;
          
          await sendMessage(chatId, "<i>Memuat menu utama...</i>", mainKeyboard);
          
          await sendMessage(chatId, welcomeMsg, { inline_keyboard: [[{ text: 'LIST PRODUK', callback_data: 'show_list' }], [{ text: 'STOK', callback_data: 'show_stok' }]] });
        }
      } else {
        const rawSession = await redis.get(`session:${chatId}`);
        let session = safeJsonParse<any>(rawSession, {});
      
        const isValidInput = (str: string) => str.replace(/[\.\-\s]/g, '').length > 0;
        
        if (session.step === 'REG_NAME') { 
          if (!isValidInput(text)) {
            await sendMessage(chatId, "⚠️ Nama tidak boleh kosong.\nMasukkan <b>Nama</b> Anda:");
            return NextResponse.json({ ok: true });
          }
          session.name = text; session.step = 'REG_EMAIL'; 
          await redis.set(`session:${chatId}`, JSON.stringify(session)); 
          await sendMessage(chatId, "Masukkan <b>Email</b>:"); 
        }
        else if (session.step === 'REG_EMAIL') { 
          if (!isValidInput(text)) {
            await sendMessage(chatId, "⚠️ Email tidak boleh kosong.\nMasukkan <b>Email</b> Anda:");
            return NextResponse.json({ ok: true });
          }
          session.email = text; session.step = 'REG_WA'; 
          await redis.set(`session:${chatId}`, JSON.stringify(session)); 
          await sendMessage(chatId, "Masukkan <b>Nomor WhatsApp</b>:"); 
        }
        else if (session.step === 'REG_WA') {
          if (!isValidInput(text)) {
            await sendMessage(chatId, "⚠️ Nomor WhatsApp tidak boleh kosong.\nMasukkan <b>Nomor WhatsApp</b> Anda:");
            return NextResponse.json({ ok: true });
          }
          await redis.set(`user:${chatId}`, JSON.stringify({ name: session.name, email: session.email, wa: text }));
          await redis.del(`session:${chatId}`);
          
          const userList = safeJsonParse<number[]>(await redis.get('autoorder_user_list'), []);
          if (!userList.includes(chatId)) { 
            userList.push(chatId); 
            await redis.set('autoorder_user_list', JSON.stringify(userList)); 
          }
          await sendMessage(chatId, `✅ Pendaftaran Berhasil!`, mainKeyboard);

          const usernameStr = body.message.chat.username ? `@${body.message.chat.username}` : '-';
          const newUserMsg = `╭┈┈┈┈ [ <b>PENGGUNA BARU</b> ] ┈┈┈┈╮\n┊\n┊   CHAT ID: <code>${chatId}</code>\n┊   USERNAME: ${usernameStr}\n┊   NAMA: ${session.name}\n┊   EMAIL: ${session.email}\n┊   NOMOR: ${text}\n┊\n╰┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈┈╯`;
          await sendInvoiceMessage(ADMIN_IDS[0], newUserMsg);
        } 
        else if (session.step === 'WAITING_PM') {
            const username = body.message.chat.username ? `@${body.message.chat.username}` : 'Tidak tersedia';
            const senderInfo = `Pengirim: <b>${body.message.chat.first_name}</b> (${username} | <code>${chatId}</code>)`;
            const adminReplyMarkup = { inline_keyboard: [[{ text: '💬 Balas Pesan', callback_data: `reply_pm:${chatId}` }]] };

            if (body.message.photo) {
              const photoId = body.message.photo[body.message.photo.length - 1].file_id;
              const caption = body.message.caption || '';
              await sendPhoto(ADMIN_IDS[0], photoId, `📩 <b>PESAN BARU DARI USER</b>\n${senderInfo}\n\nPesan:\n${caption}`, adminReplyMarkup);
            } else if (text) {
              await sendMessage(ADMIN_IDS[0], `📩 <b>PESAN BARU DARI USER</b>\n${senderInfo}\n\nPesan:\n${text}`, adminReplyMarkup);
            }

            await redis.del(`session:${chatId}`);
            await sendMessage(chatId, "Pesan berhasil terkirim ke Admin.", mainKeyboard);
        } 
        else if (session.step === 'ADMIN_REPLY') {
            const targetId = session.target;
            const replyPrefix = `📩 <b>PESAN BALASAN DARI ADMIN</b>\n\n`;
            const userReplyMarkup = { inline_keyboard: [[{ text: '💬 Balas Pesan', callback_data: 'reply_to_admin' }]] };

            if (body.message.photo) {
              const photoId = body.message.photo[body.message.photo.length - 1].file_id;
              const caption = body.message.caption || '';
              await sendPhoto(targetId, photoId, `${replyPrefix}${caption}`, userReplyMarkup);
            } else if (text) {
              await sendMessage(targetId, `${replyPrefix}${text}`, userReplyMarkup);
            } else {
              await sendMessage(chatId, "⚠️ Format tidak didukung. Silakan kirim teks atau gambar.");
              return NextResponse.json({ ok: true });
            }

            await redis.del(`session:${chatId}`);
            await sendMessage(chatId, `✅ Pesan balasan berhasil dikirim ke user <code>${targetId}</code>.`, mainKeyboard);
        }
        else if (session.step === 'ADMIN_CHAT_USER') {
            const targetId = Number(session.target);
            const msgPrefix = `📩 <b>PESAN DARI ADMIN</b>\n\n`;
            const userReplyMarkup = { inline_keyboard: [[{ text: '💬 Balas Pesan', callback_data: 'reply_to_admin' }]] };
            let sendRes: any;

            if (body.message.photo) {
              const photoId = body.message.photo[body.message.photo.length - 1].file_id;
              const caption = body.message.caption || '';
              sendRes = await sendPhoto(targetId, photoId, `${msgPrefix}${caption}`, userReplyMarkup);
            } else if (text) {
              sendRes = await sendMessage(targetId, `${msgPrefix}${text}`, userReplyMarkup);
            } else {
              await sendMessage(chatId, "⚠️ Format tidak didukung. Silakan kirim teks atau 1 gambar.");
              return NextResponse.json({ ok: true });
            }

            await redis.del(`session:${chatId}`);
            if (sendRes?.ok) {
              await sendMessage(chatId, `✅ Pesan berhasil dikirim ke user <code>${targetId}</code>.`, mainKeyboard);
            } else {
              await sendMessage(chatId, `❌ Gagal mengirim pesan ke user <code>${targetId}</code>.\nAlasan: <code>${sendRes?.description || 'User belum /start atau memblokir bot'}</code>`, mainKeyboard);
            }
        }
        else if (textUpper === 'LIST PRODUK') { 
            await renderCatalog(chatId, undefined, false); 
        } 
        else if (textUpper === 'STOK') { 
            await renderCatalog(chatId, undefined, true); 
        } 
        else if (textUpper === 'CHAT ADMIN') { 
            await redis.set(`session:${chatId}`, JSON.stringify({ step: 'WAITING_PM' })); 
            await sendMessage(chatId, "Silakan tulis pesan Anda:\n(Bisa teks atau gambar) bot hanya dapat menerima 1 gambar", { inline_keyboard: [[{ text: '❌ Batal', callback_data: 'cancel_pm' }]] }); 
        }
      }
    }
    return NextResponse.json({ ok: true });
  } catch (error: any) { 
    console.error('[BOT WEBHOOK ERROR]', error?.message || error); 
    return NextResponse.json({ ok: true }, { status: 200 }); 
  }
}