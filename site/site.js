// The old investigation was the root page. Preserve its published deep links.
const isHome = document.documentElement.dataset.page === 'home';
if (
  isHome &&
  /^(?:#(?:finding|trace|witness|inspector|root-cause|delegation|live|diagnostic|reproduction|reproduce|downloads|appendix|ledger-table)(?:$|[=:/?&-])|#run-)/.test(
    location.hash,
  )
) {
  location.replace('investigations/effective-access/report.html' + location.search + location.hash);
}
for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', async () => {
    const code = document.getElementById(button.dataset.copy);
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = 'Copied';
    } catch {
      button.textContent = 'Select the command to copy';
    }
  });
}
