'use strict'

// Escapa texto para insertarlo dentro de HTML (por ejemplo, el nombre
// del usuario en un email). Sin esto, un nombre con etiquetas como
// <script> o <a href> se interpretaría como HTML en el cliente de correo.
const escapeHtml = (text) => String(text ?? '').replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
}[c]))

module.exports = { escapeHtml }
