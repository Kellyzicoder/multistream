// The app's icon in the taskbar (Windows) or dock (Mac), drawn in the main colour picked in Settings. Both the
// Livestream page and the Production use this, so it follows the colour whichever one is open.
(function () {
  let last = '';
  // mixes a colour towards grey level `to` (0-255) by t (0-1)
  const mix = (hex, to, t) => '#' + [0, 1, 2].map((i) => Math.round(parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) * (1 - t) + to * t).toString(16).padStart(2, '0')).join('');
  window.msAppIcon = function (col) {
    if (!/^#[0-9a-fA-F]{6}$/.test(col || '') || col === last || !(window.msNative && window.msNative.setAppIcon)) return;
    last = col;
    try {
      // the same rounded tile as the installed icon, with the "M" and the red dot
      const N = 512, k = N / 1024, c = document.createElement('canvas'); c.width = c.height = N;
      const x = c.getContext('2d');
      const tile = new Path2D(); tile.roundRect(6 * k, 6 * k, 1012 * k, 1012 * k, 190 * k);
      const g = x.createLinearGradient(0, 0, 0, N); g.addColorStop(0, mix(col, 10, 0.86)); g.addColorStop(1, '#090b0e');
      x.fillStyle = g; x.fill(tile); x.lineWidth = 10 * k; x.strokeStyle = '#1e2630'; x.stroke(tile);
      const s = 10.28 * k; // the in-app logo is drawn in a 100-wide box; this is its size on the tile
      x.save(); x.lineCap = x.lineJoin = 'round'; x.lineWidth = 15 * s; x.strokeStyle = col; x.shadowColor = col + '99'; x.shadowBlur = 36 * k;
      x.beginPath(); x.moveTo(31 * s, 59 * s); x.lineTo(31 * s, 28 * s); x.lineTo(50 * s, 47 * s); x.lineTo(69 * s, 28 * s); x.lineTo(69 * s, 59 * s); x.stroke(); x.restore();
      x.fillStyle = '#3f1d22'; x.beginPath(); x.arc(512 * k, 870 * k, 92 * k, 0, Math.PI * 2); x.fill();
      x.fillStyle = '#ff4d5a'; x.beginPath(); x.arc(512 * k, 870 * k, 55 * k, 0, Math.PI * 2); x.fill();
      window.msNative.setAppIcon(c.toDataURL('image/png')).catch(() => {});
    } catch {}
  };
})();
