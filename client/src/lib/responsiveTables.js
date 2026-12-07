/*
 * On phones, tables (`table.table`) are shown as one card per row (see styles.css). Each cell then
 * needs its column name, which CSS reads from data-label. Rather than writing it on every <td> in
 * every page, this copies each column's <th> text onto its cells whenever a table appears or changes.
 */
function labelTable(table) {
  const heads = [...table.querySelectorAll(':scope > thead > tr > th')].map((th) => th.textContent.trim());
  if (!heads.length) return;
  for (const row of table.querySelectorAll(':scope > tbody > tr')) {
    [...row.children].forEach((cell, i) => {
      const label = heads[i] || '';
      if (cell.getAttribute('data-label') !== label) cell.setAttribute('data-label', label);
    });
  }
}

export function installResponsiveTables(root = document.body) {
  let queued = false;
  const run = () => {
    queued = false;
    root.querySelectorAll('table.table').forEach(labelTable);
  };
  const schedule = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(run);
  };
  // Only structure changes matter; our own data-label writes are attribute changes and don't re-trigger.
  new MutationObserver(schedule).observe(root, { childList: true, subtree: true, characterData: true });
  schedule();
}
