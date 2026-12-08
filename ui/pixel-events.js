document.addEventListener('click', async (event) => {
  const action = event.target.closest('[data-pixel]')?.dataset.pixel;
  if (!action || pixelBusy) return;
  pixelBusy = true;
  try {
    if (action === 'capture') await pixelCapture();
    if (action === 'resample') {
      if (!pixelImage || !pixelImageInfo || pixelOwner !== pixelOwnerKey()) throw new Error('Capture/upload an image for this session first');
      const info = pixelImageInfo;
      pixelLast = pixelSample(pixelImage, info.source, info.context, $('#pixel-points').value, info.note);
      pixelLast.at = info.at; // resampling does not make an old screenshot fresh
      pixelRender(); wsp.repKey = ''; await wspReport();
    }
    if (action === 'clear') { pixelImage = null; pixelImageInfo = null; pixelLast = null; pixelOwner = ''; pixelRender(); wsp.repKey = ''; await wspReport(); }
  } catch (e) { pixelFailure(e, 'display-capture'); }
  finally { pixelBusy = false; }
});
function pixelFailure(error, source) {
  try {
    const context = pixelContext(); pixelOwner = context.owner;
    pixelLast = { status: 'unavailable', source, sig: context.sig, page: context.page, at: Date.now(), note: String(error.message).slice(0, 600) };
    pixelRender(); wsp.repKey = ''; wspReport();
  } catch { const out = $('#pixel-output'); if (out) out.textContent = error.message; }
}
document.addEventListener('change', async (event) => {
  if (event.target.id !== 'pixel-upload' || pixelBusy) return;
  pixelBusy = true;
  try { await pixelUpload(event.target.files[0]); }
  catch (e) { pixelFailure(e, 'uploaded-image'); }
  finally { pixelBusy = false; event.target.value = ''; }
});
