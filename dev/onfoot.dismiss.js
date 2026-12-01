(() => {
  // close the driving-test offer (skip) so the game is unpaused for on-foot play-tests
  const bs = [...document.querySelectorAll('button')].filter((b) => b.offsetParent);
  const skip = bs.find((b) => /skip|later|not now|without/i.test(b.textContent));
  if (skip) skip.click();
  if (window.__game.ui.paused) window.__game.ui.setPaused(false);
  return JSON.stringify({ buttons: bs.map((b) => b.textContent.trim()).slice(0, 8), paused: window.__game.ui.paused });
})()
