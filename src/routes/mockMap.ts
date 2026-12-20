import { Router } from 'express';
import { deflateSync } from 'node:zlib';

export const mockMapRouter = Router();

/** 计算 PNG 标准 CRC32 校验码 */
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

/** 构造单个 PNG 数据块（length + type + data + crc） */
function makeChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

/** 将 RGBA 像素缓冲编码为标准 PNG 图片 Buffer（零第三方依赖） */
function encodePng(width: number, height: number, rgba: Uint8Array): Buffer {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // 8-bit
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // 无过滤
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }
  const compressed = deflateSync(raw, { level: 6 });

  return Buffer.concat([
    sig,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** 根据经纬度生成一张带路网、水系、绿地与中心大头针的模拟静态地图 PNG */
function renderMockMapPng(lat: number, lng: number, width = 460, height = 220): Buffer {
  const rgba = new Uint8Array(width * height * 4);
  // 用经纬度小数位做确定性偏移，让不同坐标展示不同路网位置
  const ox = Math.floor(Math.abs(lng * 10000) % 90);
  const oy = Math.floor(Math.abs(lat * 10000) % 70);

  const setPixel = (x: number, y: number, r: number, g: number, b: number, a = 255) => {
    if (x < 0 || x >= width || y < 0 || y >= height) return;
    const idx = (y * width + x) * 4;
    if (a === 255) {
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = 255;
    } else {
      const alpha = a / 255;
      rgba[idx] = Math.round(r * alpha + rgba[idx]! * (1 - alpha));
      rgba[idx + 1] = Math.round(g * alpha + rgba[idx + 1]! * (1 - alpha));
      rgba[idx + 2] = Math.round(b * alpha + rgba[idx + 2]! * (1 - alpha));
      rgba[idx + 3] = 255;
    }
  };

  // 1. 浅灰绿底色 + 公园绿地 + 水系河道 + 道路网格
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      // 默认浅灰绿地图底色 #EDF3F0
      let r = 237;
      let g = 243;
      let b = 240;

      // 公园绿地色块 #D5ECDF
      const px = (x + ox) % 240;
      const py = (y + oy) % 180;
      if ((px > 18 && px < 88 && py > 20 && py < 78) || (px > 155 && px < 220 && py > 105 && py < 160)) {
        r = 213;
        g = 236;
        b = 223;
      }

      // 斜向水系河道 #C7E3F4
      const riverCenter = Math.sin((x + ox) / 68) * 18 + y * 0.42 + 24;
      if (Math.abs(y - riverCenter * 0.85) < 11) {
        r = 199;
        g = 227;
        b = 244;
      }

      // 次干道细网格 #E1E9E5
      if ((x + ox) % 48 < 3 || (y + oy) % 44 < 3) {
        r = 225;
        g = 233;
        b = 229;
      }

      // 主干道宽白线 #FFFFFF + 浅黄高架 #FFF5D6
      if ((x + ox) % 144 < 9 || (y + oy) % 110 < 8) {
        r = 255;
        g = 255;
        b = 255;
      }
      if (Math.abs((y + oy) - ((x + ox) * 0.28 + 38)) < 4) {
        r = 255;
        g = 243;
        b = 205;
      }

      setPixel(x, y, r, g, b);
    }
  }

  // 2. 中心定位点脉冲光圈（翡翠绿半透明）
  const cx = Math.floor(width / 2);
  const cy = Math.floor(height / 2) + 8;
  for (let dy = -34; dy <= 34; dy++) {
    for (let dx = -34; dx <= 34; dx++) {
      const dist = Math.hypot(dx, dy);
      if (dist <= 32) {
        setPixel(cx + dx, cy + dy, 14, 138, 120, 42);
      }
    }
  }

  // 3. 中心阴影椭圆
  for (let dy = -5; dy <= 5; dy++) {
    for (let dx = -12; dx <= 12; dx++) {
      if ((dx * dx) / 144 + (dy * dy) / 25 <= 1) {
        setPixel(cx + dx, cy + dy + 2, 16, 36, 32, 70);
      }
    }
  }

  // 4. 红色定位大头针（水滴形 + 白色圆芯）
  const pinHeadY = cy - 22;
  const pinRadius = 15;
  for (let y = pinHeadY - pinRadius - 2; y <= cy + 1; y++) {
    for (let x = cx - pinRadius - 2; x <= cx + pinRadius + 2; x++) {
      const dx = x - cx;
      const dy = y - pinHeadY;
      const inHead = dx * dx + dy * dy <= pinRadius * pinRadius;
      // 针尖三角区
      const t = (y - pinHeadY) / (cy - pinHeadY);
      const inTip = y >= pinHeadY && y <= cy && Math.abs(dx) <= (1 - t) * pinRadius * 0.92;
      if (inHead || inTip) {
        setPixel(x, y, 229, 72, 77); // 设计稿红 #E5484D
      }
      // 白色圆芯
      if (dx * dx + dy * dy <= 30) {
        setPixel(x, y, 255, 255, 255);
      }
    }
  }

  return encodePng(width, height, rgba);
}

/** 模拟静态地图缩略图接口：返回标准 PNG 图片，供六端验证位置消息 ext.thumbnailUrl 渲染 */
mockMapRouter.get('/api/mock-map', (req, res) => {
  const lat = Number(req.query.lat) || 39.9087;
  const lng = Number(req.query.lng) || 116.3975;
  const png = renderMockMapPng(lat, lng);
  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.send(png);
});
