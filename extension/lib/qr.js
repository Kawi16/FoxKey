import qrcode from '../vendor/qrcode-generator/qrcode.js';

export function qrDataUri(text) {
  const qr = qrcode(0, 'M'); 
  qr.addData(text);
  qr.make();
  const svg = qr.createSvgTag({ cellSize: 6, margin: 12, scalable: true });
  return 'data:image/svg+xml;base64,' + btoa(svg);
}
