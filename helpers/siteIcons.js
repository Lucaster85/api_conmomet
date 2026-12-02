"use strict";

// Claves de ícono que acepta el sitio público (FLOWS.md §86). DUPLICADA a propósito de PUBLIC_ICONS en
// conmomet-app/src/components/public/icons.tsx: son dos repos y no hay dónde compartirla. Si se agrega un ícono
// en uno hay que agregarlo en el otro; el controller responde 400 ante una clave desconocida.
const SITE_ICON_KEYS = [
  "phone",
  "mail",
  "pin",
  "whatsapp",
  "instagram",
  "facebook",
  "briefcase",
  "shirt",
  "crane",
  "lathe",
  "sheet-bend",
  "wrench",
  "roof",
  "weld",
  "paint-roller",
  "container",
  "blueprint",
  "check",
];

module.exports = { SITE_ICON_KEYS };
