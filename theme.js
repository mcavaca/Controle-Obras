/* Aplica o tema salvo antes de desenhar a página (evita "piscar"). Padrão: claro (branco algodão). */
try {
  var p = JSON.parse(localStorage.getItem('co_prefs') || '{}');
  var t = p.temaV === 5 ? p.tema : 'claro';
  document.documentElement.dataset.theme = t === 'escuro' ? 'dark' : t === 'auto' ? 'auto' : 'light';
} catch (e) { document.documentElement.dataset.theme = 'light'; }
