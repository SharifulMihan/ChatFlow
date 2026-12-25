/**
 * print.js
 * Standalone MV3 CSP-compliant controller for ChatFlow Print / PDF preview tabs.
 */
(() => {
  if (window.__cfPrintInit) return;
  window.__cfPrintInit = true;

  function bindToolbar() {
    const printBtn = document.getElementById('cf-print-btn');
    if (printBtn) {
      printBtn.addEventListener('click', () => {
        window.print();
      });
    }

    const closeBtn = document.getElementById('cf-close-btn');
    if (closeBtn) {
      closeBtn.addEventListener('click', () => {
        window.close();
      });
    }
  }

  function triggerAutoPrint() {
    if (window.__cfPrintAutoTriggered) return;
    window.__cfPrintAutoTriggered = true;
    setTimeout(() => {
      try {
        window.print();
      } catch (_) {}
    }, 250);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      bindToolbar();
      triggerAutoPrint();
    });
  } else {
    bindToolbar();
    triggerAutoPrint();
  }
})();
