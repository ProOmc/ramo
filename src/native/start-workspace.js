'use strict';

(() => {
  const screen = document.getElementById('ramo-startup');
  const detail = screen.querySelector('p');
  const retry = screen.querySelector('button');
  const failed = () => {
    if (!screen.isConnected) return;
    screen.querySelector('h1').textContent = 'Ramo couldn’t open';
    screen.querySelector('.startup-indicator').hidden = true;
    detail.textContent = 'Try again. If this keeps happening, make sure you extracted the entire Ramo folder before opening Ramo.exe.';
    retry.hidden = false;
  };
  retry.addEventListener('click', () => location.reload());
  window.addEventListener('error', (event) => {
    if (event.filename && event.filename.endsWith('/renderer.js')) failed();
  });
  window.setTimeout(() => {
    if (screen.isConnected && retry.hidden) detail.textContent = 'Still starting. The first launch can take a little longer.';
  }, 12000);
  // Let the lightweight status paint before the bundled workspace blocks the
  // renderer. No remote assets or additional privileges are needed.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const main = document.createElement('script');
    main.src = './renderer.js';
    main.addEventListener('error', failed, { once: true });
    main.addEventListener('load', () => {
      const pet = document.createElement('script');
      pet.src = './pet-bridge.js';
      document.body.append(pet);
    }, { once: true });
    document.body.append(main);
  }));
})();
