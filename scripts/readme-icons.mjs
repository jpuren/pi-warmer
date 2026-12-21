// Draws the network view's Pi-hole icons as SVG files for the README.
// The shapes and colors copy serverGlyph, crown and slaveBadge in
// public/js/topology.js: if you change those, change this file to match.
//
// Usage: node scripts/readme-icons.mjs [output folder]   (default: docs/icons)
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const out = process.argv[2] || fileURLToPath(new URL('../docs/icons', import.meta.url));
mkdirSync(out, { recursive: true });
const C = { lime: '#39ff88', amber: '#ffb020', red: '#ff3860', white: '#e1faff', grey: '#5a6e82' };
const W = 72, H = 60, x = 36, y = 30, s = 40;
const wrap = (body, w = W, h = H) => `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<defs>${['lime','amber','red','grey'].map(k => `<radialGradient id="g-${k}"><stop offset="0" stop-color="${C[k]}" stop-opacity="0.6"/><stop offset="0.4" stop-color="${C[k]}" stop-opacity="0.2"/><stop offset="1" stop-color="${C[k]}" stop-opacity="0"/></radialGradient>`).join('')}</defs>
<rect width="${w}" height="${h}" rx="8" fill="#060c1a"/>
${body}
</svg>
`;
function server(top, bottom, { down = false, crossed = false } = {}) {
  const body = down ? C.red : C.white;
  const w = s * 1.15, h = s * 0.4, gap = s * 0.14;
  let p = '';
  [y - h - gap / 2, y + gap / 2].forEach((uy, k) => {
    const led = k === 0 ? top : bottom;
    const lx = x - w / 2 + s * 0.2, ly = uy + h / 2;
    p += `<rect x="${x - w / 2}" y="${uy}" width="${w}" height="${h}" rx="${s * 0.09}" fill="rgba(10,20,40,0.92)" stroke="${body}" stroke-width="${s * 0.09}"/>`;
    p += `<circle cx="${lx}" cy="${ly}" r="${s * 0.3}" fill="url(#g-${led})"/><circle cx="${lx}" cy="${ly}" r="${s * 0.09}" fill="${C[led]}"/>`;
    for (let i = 0; i < 3; i++) {
      const vx = x + w * 0.02 + i * s * 0.17;
      p += `<line x1="${vx}" y1="${uy + h * 0.28}" x2="${vx}" y2="${uy + h * 0.72}" stroke="${body}" stroke-opacity="0.5" stroke-width="${s * 0.06}"/>`;
    }
  });
  if (crossed) p += `<line x1="${x - s * 0.7}" y1="${y + s * 0.55}" x2="${x + s * 0.7}" y2="${y - s * 0.55}" stroke="${C.red}" stroke-width="2.6"/>`;
  return wrap(p);
}
const icons = {
  'healthy': server('lime', 'lime'),
  'warning': server('amber', 'lime'),
  'upstream-failing': server('amber', 'amber'),
  'dns-failing': server('amber', 'red'),
  'no-probe': server('lime', 'grey'),
  'refusing': server('red', 'red', { down: true }),
  'offline': server('red', 'grey', { down: true, crossed: true }),
};
// crown and slave badges, 32x32
const B = 32, c = 16;
const crown = (() => {
  const r = 9;
  const pts = [[-r, r*0.55],[-r,-r*0.35],[-r*0.5,r*0.1],[0,-r*0.75],[r*0.5,r*0.1],[r,-r*0.35],[r,r*0.55]].map(([a,b]) => `${c+a},${c+2+b}`).join(' ');
  const dots = [[-r,-r*0.35],[0,-r*0.75],[r,-r*0.35]].map(([a,b]) => `<circle cx="${c+a}" cy="${c+2+b}" r="${r*0.17}" fill="#fff8dc"/>`).join('');
  return wrap(`<polygon points="${pts}" fill="#ffcd46" stroke="rgba(90,50,0,0.9)" stroke-width="1.3" stroke-linejoin="round"/>${dots}`, B, B);
})();
icons['crown'] = crown;
for (const k of ['lime', 'amber', 'red', 'grey']) {
  const r = 10;
  icons[`slave-${k}`] = wrap(`<circle cx="${c}" cy="${c}" r="${r}" fill="rgba(6,12,26,0.96)" stroke="${C[k]}" stroke-width="2.4"/>
<path d="M${c} ${c - r*0.5}V${c + r*0.45}M${c - r*0.38} ${c + r*0.08}L${c} ${c + r*0.48}L${c + r*0.38} ${c + r*0.08}" fill="none" stroke="${C[k]}" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>`, B, B);
}
for (const [n, svg] of Object.entries(icons)) writeFileSync(`${out}/${n}.svg`, svg);
console.log(Object.keys(icons).join('\n'));
