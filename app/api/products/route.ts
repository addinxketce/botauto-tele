import { NextResponse } from 'next/server';
import { redis } from '@/lib/redis';

export const maxDuration = 60;

const escapeHtml = (s: any) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function sendRestockAlert(token: string, chatId: string, text: string) {
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
      }),
    });
  } catch (err) {
    console.error('[RESTOCK NOTIFY ERROR]', chatId, err);
  }
}

export async function GET() {
  try {
    const data: any = await redis.get('autoorder_products');
    const products = typeof data === 'string' ? JSON.parse(data) : (data || []);
    
    // SINKRONISASI: Tarik data akun dari Redis List (Lemari Baru) dan gabungkan ke JSON 
    // Biar Frontend Admin Panel lu tetep bisa ngebaca dan nampilin datanya dengan normal
    await Promise.all(products.map(async (prod: any) => {
        const list: any = await redis.lrange(`inventory:${prod.id}`, 0, -1);
        if (list && list.length > 0) {
            prod.stocks = list.map((item: any) => typeof item === 'string' ? JSON.parse(item) : item);
            prod.stock = list.length;
        } else {
            prod.stocks = [];
            prod.stock = 0;
        }
    }));

    return NextResponse.json({ success: true, data: products });
  } catch (error) {
    console.error('Gagal get products:', error);
    return NextResponse.json({ success: false, data: [] }, { status: 500 });
  }
}

// MENYIMPAN / UPDATE DATA PRODUK DARI DASHBOARD ADMIN KE UPSTASH
export async function POST(req: Request) {
  try {
    const body = await req.json();
    
    if (body.products) {
      // SINKRONISASI SAAT ADMIN NGE-SAVE: 
      // Pisahin data akun dari JSON dan masukin ke Redis List secara terpisah secara Atomic
      await Promise.all(body.products.map(async (prod: any) => {
          const inventoryKey = `inventory:${prod.id}`;
          
          // Hapus antrean lama, timpa dengan antrean data terbaru dari Admin
          await redis.del(inventoryKey);
          
          if (prod.stocks && prod.stocks.length > 0) {
              for (const item of prod.stocks) {
                  await redis.rpush(inventoryKey, JSON.stringify(item));
              }
              prod.stock = prod.stocks.length;
          } else {
              prod.stock = 0;
          }
          
          // KOSONGKAN isi akun dari JSON utama biar enteng dan kebal dari bentrok (Race Condition)
          prod.stocks = []; 
      }));

      // Simpan katalog (nama, harga, S&K, Dll tanpa membawa data kredensial akun) ke redis
      await redis.set('autoorder_products', JSON.stringify(body.products));

      // --- LOGIC NOTIF RESTOCK OTOMATIS ---
      try {
        const botTags = ['main', 'cabang'] as const;
        const notificationsByTag: Record<string, Map<string, { name: string; stock: number }[]>> = {
          main: new Map(),
          cabang: new Map(),
        };

        for (const prod of body.products) {
          const master = prod.masterId
            ? body.products.find((m: any) => String(m.id) === String(prod.masterId))
            : prod;
          const effectiveStock = master ? (Number(master.stock) || 0) : 0;
          if (effectiveStock <= 0) continue;

          for (const tag of botTags) {
            if (tag === 'cabang' && prod.isActiveBot2 === false) continue;

            const subKey = `restock_subs:${tag}:${prod.id}`;
            const subscribers = await redis.smembers(subKey);
            if (!subscribers || subscribers.length === 0) continue;

            // Langsung hapus daftar tunggu biar nggak dobel kirim kalau admin klik save dua kali
            await redis.del(subKey);

            for (const rawId of subscribers) {
              const userId = String(rawId);
              const existing = notificationsByTag[tag].get(userId) || [];
              existing.push({ name: prod.name || 'Produk', stock: effectiveStock });
              notificationsByTag[tag].set(userId, existing);
            }
          }
        }

        for (const tag of botTags) {
          const userMap = notificationsByTag[tag];
          if (userMap.size === 0) continue;

          const savedToken = await redis.get(`restock_bot_token:${tag}`);
          const token = (typeof savedToken === 'string' && savedToken)
            ? savedToken
            : (tag === 'main' ? (process.env.BOT_USER_TOKEN || '') : '');

          if (!token) continue;

          const entries = Array.from(userMap.entries());
          const BATCH_SIZE = 20;

          for (let i = 0; i < entries.length; i += BATCH_SIZE) {
            const batch = entries.slice(i, i + BATCH_SIZE);
            await Promise.allSettled(
              batch.map(([userId, items]) => {
                const msg = items.length === 1
                  ? `🔔 <b>PRODUCT RESTOCKED</b>\n\nproduk <b>${escapeHtml(items[0].name)}</b> sudah tersedia kembali (Stok: <b>${items[0].stock} avail</b>)\n\nSilakan klik menu <b>STOK</b> di bawah untuk melakukan pembelian.`
                  : `🔔 <b>RESTOCKED!</b>\n\nproduk yang kamu tunggu sudah tersedia kembali:\n${items.map((item) => `• <b>${escapeHtml(item.name)}</b> (Stok: ${item.stock} avail)`).join('\n')}\n\nSilakan klik menu <b>STOK</b> di bawah untuk melakukan pembelian.`;

                return sendRestockAlert(token, userId, msg);
              })
            );

            if (i + BATCH_SIZE < entries.length) {
              await new Promise((r) => setTimeout(r, 1000));
            }
          }
        }
      } catch (notifyErr) {
        console.error('[RESTOCK FLOW ERROR]', notifyErr);
      }
    }

    // --- LOGIC TAMBAHAN: SIMPAN ARSIP HISTORY SKU ---
    if (body.newArchive && Array.isArray(body.newArchive) && body.newArchive.length > 0) {
      const archiveData: any = await redis.get('autoorder_sku_archive');
      const existingArchive = typeof archiveData === 'string' ? JSON.parse(archiveData) : (archiveData || []);
      
      const updatedArchive = [...body.newArchive, ...existingArchive];
      await redis.set('autoorder_sku_archive', JSON.stringify(updatedArchive));
    }

    return NextResponse.json({ success: true, message: 'Berhasil disimpan ke Upstash!' });
  } catch (error) {
    console.error('Gagal save products:', error);
    return NextResponse.json({ success: false, error: 'Internal Server Error' }, { status: 500 });
  }
}