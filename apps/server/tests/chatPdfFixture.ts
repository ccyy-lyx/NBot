import { createHash, randomUUID } from 'node:crypto';

/** 生成有真实交叉引用、页面流和 Unicode 字符映射的内存 PDF。 */
export function makeChatPdf(pages: string[], encryption?: { password: string }): Buffer {
  const pageIds = pages.map((_, index) => 6 + index * 2);
  const unicode = (text: string) =>
    Buffer.from(text, 'utf16le').swap16().toString('hex');
  const characters = [...new Set(pages.flatMap((page) => [...page]))];
  const codes = new Map(characters.map((character, index) => [
    character, (index + 1).toString(16).padStart(4, '0'),
  ]));
  const stream = (content: string) =>
    `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}\nendstream`;
  const cmap = [...codes].map(([char, id]) => `<${id}> <${unicode(char)}>`);
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type0 /BaseFont /Fixture /Encoding /Identity-H /DescendantFonts [4 0 R] /ToUnicode 5 0 R >>',
    '<< /Type /Font /Subtype /CIDFontType2 /BaseFont /Fixture /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /DW 1000 >>',
    stream(`/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CMapName /Fixture def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${cmap.length} beginbfchar\n${cmap.join('\n')}\nendbfchar\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`),
  ];
  for (const [index, page] of pages.entries()) {
    const hex = [...page].map((character) => codes.get(character)).join('');
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${Math.max(600, page.length * 12 + 100)} 800] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageIds[index] + 1} 0 R >>`,
      stream(hex ? `BT /F1 12 Tf 36 720 Td <${hex}> Tj ET` : 'q 0 0 40 40 re f Q')
    );
  }
  let trailerEncryption = '';
  if (encryption) {
    // PDF Standard Security R2 验证样例，固定的文件 ID 和口令均为虚构值。
    const padding = Buffer.from('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a', 'hex');
    const id = Buffer.alloc(16, 7);
    const padPassword = (value: string) => Buffer.concat([Buffer.from(value), padding]).subarray(0, 32);
    const md5 = (...values: Buffer[]) => createHash('md5').update(Buffer.concat(values)).digest();
    const ownerKey = md5(padPassword('fixture-owner')).subarray(0, 5);
    const owner = rc4(ownerKey, padPassword(encryption.password));
    const permissions = Buffer.alloc(4);
    permissions.writeInt32LE(-4);
    const key = md5(padPassword(encryption.password), owner, permissions, id).subarray(0, 5);
    for (let index = 0; index < objects.length; index++) {
      const objectId = Buffer.alloc(5);
      objectId.writeUIntLE(index + 1, 0, 3);
      const objectKey = md5(key, objectId).subarray(0, 10);
      objects[index] = objects[index].replace(/\nstream\n([\s\S]*)\nendstream$/, (_, data: string) =>
        `\nstream\n${rc4(objectKey, Buffer.from(data, 'latin1')).toString('latin1')}\nendstream`);
    }
    const user = rc4(key, padding);
    objects.push(`<< /Filter /Standard /V 1 /R 2 /O <${owner.toString('hex')}> /U <${user.toString('hex')}> /P -4 >>`);
    trailerEncryption = ` /Encrypt ${objects.length} 0 R /ID [<${id.toString('hex')}> <${id.toString('hex')}>]`;
  }
  let pdf = '%PDF-1.7\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return `${String(offset).padStart(10, '0')} 00000 n \n`;
  });
  return Buffer.from(`${pdf}xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R${trailerEncryption} >>\nstartxref\n${pdf.length}\n%%EOF\n`, 'latin1');
}

function rc4(key: Buffer, bytes: Buffer): Buffer {
  const permutation = Array.from({ length: 256 }, (_, index) => index);
  let second = 0;
  for (let first = 0; first < 256; first++) {
    second = (second + permutation[first] + key[first % key.length]) % 256;
    [permutation[first], permutation[second]] = [permutation[second], permutation[first]];
  }
  let first = 0;
  second = 0;
  const output = Buffer.alloc(bytes.length);
  for (const [index, byte] of bytes.entries()) {
    first = (first + 1) % 256;
    second = (second + permutation[first]) % 256;
    [permutation[first], permutation[second]] = [permutation[second], permutation[first]];
    output[index] = byte ^ permutation[(permutation[first] + permutation[second]) % 256];
  }
  return output;
}

/** 用字节构造请求，保留真实 multipart 文件大小及附加 part。 */
export function pdfUpload(file: Buffer, name = '样例.pdf', extraPart = false) {
  const boundary = `fixture-${randomUUID()}`;
  return {
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      file,
      Buffer.from(extraPart ? `\r\n--${boundary}\r\nContent-Disposition: form-data; name="extra"\r\n\r\n1` : ''),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  };
}
