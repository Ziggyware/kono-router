let pixelHandle = null, pixelBusy = false;
try {
  if (navigator.mediaDevices?.setCaptureHandleConfig) {
    pixelHandle = crypto.randomUUID();
    navigator.mediaDevices.setCaptureHandleConfig({ handle: pixelHandle, exposeOrigin: true, permittedOrigins: [location.origin] });
  }
} catch { pixelHandle = null; }
async function pixelCapture() {
  if (!pixelHandle || !navigator.mediaDevices?.getDisplayMedia) throw new Error('Verified same-tab capture is unavailable here. Upload a preview screenshot instead.');
  const context = pixelContext();
  // This call is made directly from a click, before awaiting any other work.
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false, preferCurrentTab: true, selfBrowserSurface: 'include' });
  let video;
  try {
    const track = stream.getVideoTracks()[0], handle = track?.getCaptureHandle?.();
    if (track?.getSettings().displaySurface !== 'browser' || handle?.origin !== location.origin || handle?.handle !== pixelHandle) throw new Error('Select this application tab. Other screens/tabs cannot be safely mapped to preview pixels.');
    video = document.createElement('video'); video.muted = true; video.srcObject = stream;
    await video.play();
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Capture frame timed out')), (globalThis.konoTiming?.('timing_pixel_capture_1') ?? 4000));
      const done = () => { clearTimeout(timer); resolve(); };
      if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(done); else requestAnimationFrame(done);
    });
    const frame = $('#wsp-frame'), r = frame.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0 || !video.videoWidth || !video.videoHeight || getComputedStyle(frame).visibility === 'hidden') throw new Error('Show the preview before capturing its pixels');
    const sx = r.width / frame.offsetWidth, sy = r.height / frame.offsetHeight;
    let left = Math.max(0, r.left + frame.clientLeft * sx), top = Math.max(0, r.top + frame.clientTop * sy);
    let right = Math.min(innerWidth, r.left + (frame.clientLeft + frame.clientWidth) * sx), bottom = Math.min(innerHeight, r.top + (frame.clientTop + frame.clientHeight) * sy);
    for (let parent = frame.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent), clip = parent.getBoundingClientRect();
      if (/hidden|clip|scroll|auto/.test(style.overflowX)) { left = Math.max(left, clip.left); right = Math.min(right, clip.right); }
      if (/hidden|clip|scroll|auto/.test(style.overflowY)) { top = Math.max(top, clip.top); bottom = Math.min(bottom, clip.bottom); }
    }
    if (right <= left || bottom <= top) throw new Error('The preview is outside the visible viewport');
    const kx = video.videoWidth / innerWidth, ky = video.videoHeight / innerHeight;
    const px = Math.ceil(left * kx), py = Math.ceil(top * ky);
    const width = Math.floor(right * kx) - px, height = Math.floor(bottom * ky) - py;
    if (width < 1 || height < 1 || width > 8192 || height > 8192 || width * height > 16777216) throw new Error('Capture must have positive dimensions under 8192 and 16 megapixels');
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
    canvas.getContext('2d').drawImage(video, px, py, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
    for (const track of stream.getTracks()) track.stop();
    video.srcObject = null; // do not keep sharing while the bounded report is sent
    await pixelPublish(canvas, 'display-capture', context, 'Verified same-tab display capture, visible iframe content crop (overlays/clipping included). Image pixel coordinates; capture size may differ from CSS viewport.');
  } finally { for (const track of stream.getTracks()) track.stop(); if (video) video.srcObject = null; }
}
async function pixelUpload(file) {
  if (!file || !['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 8 * 1024 * 1024) throw new Error('Use a PNG/JPEG/WebP screenshot under 8 MiB');
  const context = pixelContext(), bitmap = await createImageBitmap(file);
  try {
    if (bitmap.width > 8192 || bitmap.height > 8192 || bitmap.width * bitmap.height > 16777216) throw new Error('Image exceeds 16 megapixels');
    const canvas = document.createElement('canvas'); canvas.width = bitmap.width; canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    await pixelPublish(canvas, 'uploaded-image', context, 'User-supplied screenshot. Actual image pixels; capture time and correspondence to this preview are not verified.');
  } finally { bitmap.close(); }
}
