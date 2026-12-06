// Kept out of index.html so the page can ship a strict Content-Security-Policy
// (no inline scripts). Runs before the app module.
if (location.protocol === 'file:') {
  var msg = document.getElementById('boot-msg');
  var bar = document.getElementById('boot-bar');
  var detail = document.getElementById('boot-detail');
  var retry = document.getElementById('boot-retry');
  if (msg) msg.textContent = 'OPTIMUS harus dijalankan lewat server, bukan dari berkas ini.';
  if (bar) bar.setAttribute('data-error', '1');
  if (detail) {
    detail.hidden = false;
    detail.textContent = 'Jalankan "cargo run -p optimus-server" di folder proyek, lalu buka http://localhost:8080';
  }
  if (retry) {
    retry.hidden = false;
    retry.addEventListener('click', function () { location.reload(); });
  }
}
