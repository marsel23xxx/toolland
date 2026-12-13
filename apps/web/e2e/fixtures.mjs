// Buat file uji yang tidak di-commit (PDF, JPG dengan EXIF rotasi, salinan untuk batch) di folder sementara.
import fs from 'node:fs';
import path from 'node:path';
import { deflateSync, strToU8, zipSync } from 'fflate';
import { degrees, PDFDocument, rgb, StandardFonts } from 'pdf-lib';

const HERE = path.dirname(new URL(import.meta.url).pathname);

/** Sisipkan segmen EXIF (Orientation) ke JPEG. */
function withOrientation(jpeg, orientation) {
  const exif = Buffer.alloc(34);
  exif.writeUInt16BE(0xffe1, 0);
  exif.writeUInt16BE(32, 2);
  exif.write('Exif\0\0', 4, 'latin1');
  exif.write('II', 10, 'latin1');
  exif.writeUInt16LE(42, 12);
  exif.writeUInt32LE(8, 14);
  exif.writeUInt16LE(1, 18);
  exif.writeUInt16LE(0x0112, 20);
  exif.writeUInt16LE(3, 22);
  exif.writeUInt32LE(1, 24);
  exif.writeUInt16LE(orientation, 28);
  return Buffer.concat([jpeg.subarray(0, 2), exif, jpeg.subarray(2)]);
}

export async function makeFixtures() {
  // Folder sementara di dalam project (diabaikan git), bukan /tmp bersama.
  const base = path.join(HERE, '.tmp');
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'run-'));
  for (const f of fs.readdirSync(path.join(HERE, 'fixtures')))
    fs.copyFileSync(path.join(HERE, 'fixtures', f), path.join(dir, f));
  const jpg = fs.readFileSync(path.join(dir, 'foto.jpg'));
  for (let i = 1; i <= 6; i++) fs.writeFileSync(path.join(dir, `batch-${i}.jpg`), jpg);
  // SVG tanpa width/height (hanya viewBox) dengan header XML panjang, seperti hasil Inkscape.
  fs.writeFileSync(
    path.join(dir, 'ikon.svg'),
    '<?xml version="1.0" encoding="UTF-8" standalone="no"?>\n<!-- ikon uji Toolland -->\n' +
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">' +
      '<rect width="24" height="24" fill="#2563eb"/><circle cx="12" cy="12" r="6" fill="#fff"/></svg>',
  );
  fs.writeFileSync(
    path.join(dir, 'putar-90.jpg'),
    withOrientation(fs.readFileSync(path.join(dir, 'kecil.jpg')), 6),
  );

  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 1; i <= 4; i++) {
    const p = doc.addPage([595, 842]);
    p.drawText(`Dokumen uji - halaman ${i}`, {
      x: 60,
      y: 760,
      size: 24,
      font,
      color: rgb(0, 0, 0),
    });
    if (i === 3) p.setRotation(degrees(90));
  }
  fs.writeFileSync(path.join(dir, 'teks.pdf'), await doc.save());

  // Surat fiktif untuk uji "klik tulisan lalu edit": Times, dua kolom, dan baris berwarna.
  const surat = await PDFDocument.create();
  const sp = surat.addPage([595, 842]);
  const times = await surat.embedFont(StandardFonts.TimesRoman);
  const bold = await surat.embedFont(StandardFonts.HelveticaBold);
  sp.drawText('SURAT KETERANGAN', { x: 220, y: 760, size: 14, font: bold });
  sp.drawText('Nama', { x: 72, y: 700, size: 12, font: times });
  sp.drawText(': Budi Santoso', { x: 160, y: 700, size: 12, font: times });
  sp.drawText('Jabatan', { x: 72, y: 680, size: 12, font: times });
  sp.drawText(': Staf Gudang', { x: 160, y: 680, size: 12, font: times });
  sp.drawRectangle({ x: 66, y: 630, width: 200, height: 24, color: rgb(1, 0.95, 0.7) });
  sp.drawText('Kode: A-17', { x: 72, y: 638, size: 12, font: times, color: rgb(0.1, 0.2, 0.6) });
  fs.writeFileSync(path.join(dir, 'surat.pdf'), await surat.save());

  const doc2 = await PDFDocument.create();
  const img = await doc2.embedJpg(jpg);
  for (let i = 0; i < 2; i++)
    doc2.addPage([595, 842]).drawImage(img, { x: 20, y: 300, width: 555, height: 416 });
  fs.writeFileSync(path.join(dir, 'foto.pdf'), await doc2.save());

  fs.writeFileSync(path.join(dir, 'bukan.pdf'), 'ini bukan pdf');

  // DOCX minimal yang valid untuk LibreOffice (urutan entri seperti buatan Word).
  const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
  fs.writeFileSync(
    path.join(dir, 'surat.docx'),
    zipSync({
      '[Content_Types].xml': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      ),
      '_rels/.rels': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
      ),
      'word/document.xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>Surat uji Toolland</w:t></w:r></w:p></w:body></w:document>`,
      ),
      'word/_rels/document.xml.rels': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>',
      ),
    }),
  );

  // Skripsi kecil dengan format berantakan untuk Cek Format Skripsi: Letter, margin 2,54 cm,
  // font Calibri 11 (tema), spasi 1,08, judul BAB I tanpa halaman baru, nomor tabel loncat.
  const para = (t, pPr = '', rPr = '') =>
    `<w:p>${pPr ? `<w:pPr>${pPr}</w:pPr>` : ''}<w:r>${rPr ? `<w:rPr>${rPr}</w:rPr>` : ''}<w:t xml:space="preserve">${t}</w:t></w:r></w:p>`;
  const isi =
    'Penelitian ini membahas pengaruh media pembelajaran digital terhadap hasil belajar siswa sekolah menengah atas di Kota Bandung.';
  const skripsiBody = [
    para('SKRIPSI', '<w:jc w:val="center"/>', '<w:b/>'),
    para('Kata Pengantar'),
    para(isi),
    para('BAB I', '<w:jc w:val="center"/>', '<w:b/>'),
    para('PENDAHULUAN', '<w:jc w:val="center"/>', '<w:b/>'),
    para('1.1 Latar Belakang'),
    para(isi),
    para(`${isi} Istilah blended learning sering dipakai.`),
    para('Tabel 1.1 Data responden'),
    '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Kelas</w:t></w:r></w:p></w:tc></w:tr></w:tbl>',
    para('Tabel 1.3 Data lanjutan'),
    '<w:p><w:r><w:br w:type="page"/></w:r></w:p>',
    para('BAB II', '<w:jc w:val="center"/>', '<w:b/>'),
    para('TINJAUAN PUSTAKA', '<w:jc w:val="center"/>', '<w:b/>'),
    para(isi),
    para('DAFTAR PUSTAKA', '<w:jc w:val="center"/>', '<w:b/>'),
    para('Sugiyono. (2019). Metode Penelitian Kuantitatif. Bandung: Alfabeta.'),
    '<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>',
  ].join('');
  fs.writeFileSync(
    path.join(dir, 'skripsi.docx'),
    zipSync({
      '[Content_Types].xml': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>',
      ),
      '_rels/.rels': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
      ),
      'word/document.xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="${W}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${skripsiBody}</w:body></w:document>`,
      ),
      'word/styles.xml': strToU8(
        `<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`,
      ),
      'word/_rels/document.xml.rels': strToU8(
        '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
      ),
    }),
  );

  // Foto wajah untuk uji AI: aset uji MediaPipe (Apache-2.0). Tidak di-commit; diunduh sekali ke cache.
  const cache = path.join(base, 'cache');
  fs.mkdirSync(cache, { recursive: true });
  const face = path.join(cache, 'wajah.jpg');
  if (!fs.existsSync(face)) {
    try {
      const res = await fetch('https://storage.googleapis.com/mediapipe-assets/portrait.jpg');
      if (res.ok) fs.writeFileSync(face, Buffer.from(await res.arrayBuffer()));
    } catch {
      /* offline: uji yang butuh foto wajah dilewati */
    }
  }
  if (fs.existsSync(face)) fs.copyFileSync(face, path.join(dir, 'wajah.jpg'));

  // Contoh HEIC resmi dari repo libheif. Tidak di-commit; diunduh sekali ke cache.
  const heic = path.join(cache, 'contoh.heic');
  if (!fs.existsSync(heic)) {
    try {
      const res = await fetch(
        'https://raw.githubusercontent.com/strukturag/libheif/master/examples/example.heic',
      );
      if (res.ok) fs.writeFileSync(heic, Buffer.from(await res.arrayBuffer()));
    } catch {
      /* offline: uji HEIC dilewati */
    }
  }
  // Diagram .drawio terkompresi (seperti simpanan aplikasi diagram lain), dua halaman.
  const diagramXml =
    '<mxGraphModel grid="1" gridSize="10" background="#fffbe6"><root><mxCell id="0"/><mxCell id="1" parent="0"/>' +
    '<mxCell id="a" value="Sensor &lt;b&gt;DHT22&lt;/b&gt;" style="rounded=1;whiteSpace=wrap;html=1;fillColor=#dae8fc;" vertex="1" parent="1"><mxGeometry x="40" y="40" width="120" height="60" as="geometry"/></mxCell>' +
    '<mxCell id="b" value="ESP32" style="shape=process;whiteSpace=wrap;html=1;" vertex="1" parent="1"><mxGeometry x="260" y="40" width="120" height="60" as="geometry"/></mxCell>' +
    '<mxCell id="c" value="Kirim" style="edgeStyle=orthogonalEdgeStyle;html=1;endArrow=block;" edge="1" parent="1" source="a" target="b"><mxGeometry relative="1" as="geometry"/></mxCell>' +
    '</root></mxGraphModel>';
  const packed = Buffer.from(deflateSync(strToU8(encodeURIComponent(diagramXml)))).toString(
    'base64',
  );
  fs.writeFileSync(
    path.join(dir, 'diagram.drawio'),
    `<mxfile host="test"><diagram id="p1" name="IoT">${packed}</diagram><diagram id="p2" name="Kedua"><mxGraphModel><root><mxCell id="0"/></root></mxGraphModel></diagram></mxfile>`,
  );
  if (fs.existsSync(heic)) fs.copyFileSync(heic, path.join(dir, 'contoh.heic'));
  return dir;
}
