// 极简 ZIP 读写（store + deflate），不依赖第三方包。
import { deflateRawSync, inflateRawSync, crc32 } from 'node:zlib';
import { openSync, writeSync, readSync, closeSync, statSync, readFileSync } from 'node:fs';

function dosTime(d = new Date()) {
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  return { time, date };
}

export function createZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(String(e.name), 'utf8');
    const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data ?? '');
    const method = data.length ? 8 : 0;
    const body = method === 8 ? deflateRawSync(data) : data;
    const { time, date } = dosTime(e.date);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(body.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, body);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(0x0800, 8);
    cen.writeUInt16LE(method, 10);
    cen.writeUInt16LE(time, 12);
    cen.writeUInt16LE(date, 14);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(body.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(name.length, 28);
    cen.writeUInt16LE(0, 30);
    cen.writeUInt16LE(0, 32);
    cen.writeUInt16LE(0, 34);
    cen.writeUInt16LE(0, 36);
    cen.writeUInt32LE(0, 38);
    cen.writeUInt32LE(offset, 42);
    central.push(cen, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, cd, end]);
}

export function readZip(buf) {
  // 找 EOCD（从尾部往前）
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP');
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const out = new Map();
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP 目录损坏');
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const packed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOff = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    const lnLen = buf.readUInt16LE(localOff + 26);
    const leLen = buf.readUInt16LE(localOff + 28);
    const start = localOff + 30 + lnLen + leLen;
    const body = buf.slice(start, start + packed);
    const data = method === 8 ? inflateRawSync(body) : body;
    if (data.length !== size || crc32(data) >>> 0 !== crc >>> 0) throw new Error('ZIP 校验失败: ' + name);
    out.set(name, data);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}
/**
 * 流式写 ZIP：entries 可以是 {name,data} 或 {name,path,store?}。
 * 逐个文件压缩/写入，不把所有内容同时放进内存（大备份用）。
 */
export function writeZipFile(dest, entries, onProgress) {
  const fd = openSync(dest, 'w');
  let offset = 0;
  const central = [];
  const totalBytes = entries.reduce((n, e) => n + (e.path ? statSync(e.path).size : (e.data ? e.data.length : 0)), 0);
  try {
    for (const e of entries) {
      const name = Buffer.from(String(e.name), 'utf8');
      let method = 0, crc = 0, size = 0, packed = 0, body = null, filePath = null;
      if (e.data !== undefined) {
        const data = Buffer.isBuffer(e.data) ? e.data : Buffer.from(e.data);
        size = data.length;
        crc = crc32(data) >>> 0;
        method = size ? 8 : 0;
        body = method === 8 ? deflateRawSync(data) : data;
        packed = body.length;
      } else if (e.path) {
        filePath = e.path;
        size = statSync(filePath).size;
        if (e.store) {
          method = 0;
          packed = size;
          const rfd = openSync(filePath, 'r');
          const buf = Buffer.alloc(1 << 16);
          let n, c = 0;
          while ((n = readSync(rfd, buf, 0, buf.length, null)) > 0) c = crc32(buf.subarray(0, n), c) >>> 0;
          closeSync(rfd);
          crc = c >>> 0;
        } else {
          const data = readFileSync(filePath);
          size = data.length;
          crc = crc32(data) >>> 0;
          method = size ? 8 : 0;
          body = method === 8 ? deflateRawSync(data) : data;
          packed = body.length;
        }
      } else continue;

      const { time, date } = dosTime(e.date);
      const entry = { name: e.name, method, time, date, crc, packed, size, offset };
      const head = localHeader(entry);
      if (offset + head.length + name.length + packed > 0xffffffff) throw new Error('备份超过 4GB，ZIP 放不下');
      writeSync(fd, head);
      writeSync(fd, name);
      if (body) writeSync(fd, body);
      else if (filePath) {
        const rfd = openSync(filePath, 'r');
        const buf = Buffer.alloc(1 << 16);
        let n;
        while ((n = readSync(rfd, buf, 0, buf.length, null)) > 0) writeSync(fd, buf, 0, n);
        closeSync(rfd);
      }
      central.push(entry);
      offset += head.length + name.length + packed;
      try { onProgress?.({ current: central.length, total: entries.length, name: e.name, fileBytes: size, totalBytes }); } catch {}
    }
    if (central.length > 0xffff) throw new Error('文件太多，一个 ZIP 放不下');
    const cdStart = offset;
    for (const entry of central) {
      const cen = centralHeader(entry);
      writeSync(fd, cen);
      writeSync(fd, Buffer.from(String(entry.name), 'utf8'));
      offset += cen.length + Buffer.byteLength(String(entry.name), 'utf8');
    }
    const cdLen = offset - cdStart;
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(central.length, 8);
    end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(cdLen, 12);
    end.writeUInt32LE(cdStart, 16);
    writeSync(fd, end);
    return { entries: central.length, bytes: offset + end.length };
  } finally {
    closeSync(fd);
  }
}

function localHeader(entry) {
  const nameLen = Buffer.byteLength(String(entry.name), 'utf8');
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(0x0800, 6);
  h.writeUInt16LE(entry.method, 8);
  h.writeUInt16LE(entry.time, 10);
  h.writeUInt16LE(entry.date, 12);
  h.writeUInt32LE(entry.crc, 14);
  h.writeUInt32LE(entry.packed, 18);
  h.writeUInt32LE(entry.size, 22);
  h.writeUInt16LE(nameLen, 26);
  h.writeUInt16LE(0, 28);
  return h;
}

function centralHeader(entry) {
  const nameLen = Buffer.byteLength(String(entry.name), 'utf8');
  const h = Buffer.alloc(46);
  h.writeUInt32LE(0x02014b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(20, 6);
  h.writeUInt16LE(0x0800, 8);
  h.writeUInt16LE(entry.method, 10);
  h.writeUInt16LE(entry.time, 12);
  h.writeUInt16LE(entry.date, 14);
  h.writeUInt32LE(entry.crc, 16);
  h.writeUInt32LE(entry.packed, 20);
  h.writeUInt32LE(entry.size, 24);
  h.writeUInt16LE(nameLen, 28);
  h.writeUInt16LE(0, 30);
  h.writeUInt16LE(0, 32);
  h.writeUInt16LE(0, 34);
  h.writeUInt16LE(0, 36);
  h.writeUInt32LE(0, 38);
  h.writeUInt32LE(entry.offset, 42);
  return h;
}

/** 只读 ZIP 目录（不把整个文件读进内存）。 */
export function listZipEntries(file) {
  const fd = openSync(file, 'r');
  try {
    const size = statSync(file).size;
    const tailLen = Math.min(size, 22 + 65535);
    const tail = Buffer.alloc(tailLen);
    readSync(fd, tail, 0, tailLen, size - tailLen);
    let end = -1;
    for (let i = tailLen - 22; i >= 0; i--) if (tail.readUInt32LE(i) === 0x06054b50) { end = i; break; }
    if (end < 0) throw new Error('不是有效的 ZIP');
    const count = tail.readUInt16LE(end + 10);
    const dirSize = tail.readUInt32LE(end + 12);
    const dirOffset = tail.readUInt32LE(end + 16);
    const dir = Buffer.alloc(dirSize);
    readSync(fd, dir, 0, dirSize, dirOffset);
    const entries = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > dir.length || dir.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP 目录损坏');
      const nameLen = dir.readUInt16LE(p + 28);
      const extraLen = dir.readUInt16LE(p + 30);
      const commentLen = dir.readUInt16LE(p + 32);
      entries.push({
        method: dir.readUInt16LE(p + 10),
        crc: dir.readUInt32LE(p + 16),
        packed: dir.readUInt32LE(p + 20),
        size: dir.readUInt32LE(p + 24),
        offset: dir.readUInt32LE(p + 42),
        name: dir.toString('utf8', p + 46, p + 46 + nameLen),
      });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  } finally { closeSync(fd); }
}

/** 把 ZIP 里的单个条目解到文件（store 分块复制；deflate 单条解压）。 */
export function extractZipEntryToFile(file, entry, dest) {
  const fd = openSync(file, 'r');
  try {
    const head = Buffer.alloc(30);
    readSync(fd, head, 0, 30, entry.offset);
    if (head.readUInt32LE(0) !== 0x04034b50) throw new Error('ZIP 条目损坏：' + entry.name);
    const start = entry.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28);
    if (entry.method === 0) {
      const out = openSync(dest, 'w');
      try {
        const buf = Buffer.alloc(1 << 20);
        let remain = entry.packed, pos = start, crc = 0;
        while (remain > 0) {
          const n = readSync(fd, buf, 0, Math.min(buf.length, remain), pos);
          if (n <= 0) throw new Error('ZIP 读取中断：' + entry.name);
          writeSync(out, buf, 0, n);
          crc = crc32(buf.subarray(0, n), crc) >>> 0;
          pos += n; remain -= n;
        }
        if (entry.size !== entry.packed || crc !== entry.crc) throw new Error('ZIP 校验失败：' + entry.name);
      } finally { closeSync(out); }
    } else if (entry.method === 8) {
      const raw = Buffer.alloc(entry.packed);
      readSync(fd, raw, 0, entry.packed, start);
      const data = inflateRawSync(raw, { maxOutputLength: Math.max(entry.size, 1) });
      if (data.length !== entry.size || (crc32(data) >>> 0) !== (entry.crc >>> 0)) throw new Error('ZIP 校验失败：' + entry.name);
      const out = openSync(dest, 'w');
      try { writeSync(out, data); } finally { closeSync(out); }
    } else {
      throw new Error('不支持的 ZIP 压缩方法：' + entry.method);
    }
  } finally { closeSync(fd); }
}
