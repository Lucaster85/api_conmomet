const { sendServerError } = require("../helpers/httpErrors");
const db = require("../models");
const { uploadToR2, validateSiteImage, uploadSiteImage, deleteSiteImage, publicImageUrl } = require("../helpers");

// Los tipos que se muestran en la web pública van al bucket público de imágenes del sitio (FLOWS.md §90,
// Etapa 3), con su carpeta: `slider` = las obras de "Nuestro trabajo", `banner` = el carrusel de la portada.
// El resto de los tipos (hoy sin uso) sigue en el bucket privado.
const SITE_FOLDERS = { slider: "works", banner: "hero" };

// La landing no tiene sesión: `view_url` es la URL pública fija si la imagen está en el bucket del sitio,
// o una firmada por 6 h si es una imagen vieja del privado. `url` (la referencia guardada) no se toca; el
// cliente muestra `view_url ?? url`. view_url nunca se persiste: update() solo toma
// title/description/order/is_active del body.
const withViewUrl = async (item) => {
  const plain = typeof item.toJSON === "function" ? item.toJSON() : item;
  return { ...plain, view_url: await publicImageUrl(plain.url) };
};

/** Sube el archivo de un Media según su tipo. Devuelve `{ error }` si no pasa la validación del sitio. */
const storeFile = async (file, type) => {
  const folder = SITE_FOLDERS[type];
  if (!folder) return { url: await uploadToR2(file, type) };
  const error = validateSiteImage(file);
  if (error) return { error };
  return { url: await uploadSiteImage(file, folder) };
};

module.exports = {
  getAll: async (req, res) => {
    try {
      const { count, rows } = await db.Media.findAndCountAll({
        order: [["order", "ASC"], ["created_at", "DESC"]],
      });
      return res.status(200).json({ count, data: await Promise.all(rows.map(withViewUrl)) });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  getByType: async (req, res) => {
    const { type } = req.params;
    try {
      const { count, rows } = await db.Media.findAndCountAll({
        where: { type },
        order: [["order", "ASC"], ["created_at", "DESC"]],
      });
      return res.status(200).json({ count, data: await Promise.all(rows.map(withViewUrl)) });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  // GET /public/media/type/:type — lo que ve la web: solo lo activo (el interruptor "Visible" del ABM).
  publicGetByType: async (req, res) => {
    try {
      const { count, rows } = await db.Media.findAndCountAll({
        where: { type: req.params.type, is_active: true },
        order: [["order", "ASC"], ["created_at", "DESC"]],
      });
      return res.status(200).json({ count, data: await Promise.all(rows.map(withViewUrl)) });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  get: async (req, res) => {
    try {
      const item = await db.Media.findByPk(req.params.id);
      if (!item) return res.status(400).json({ error: "Recurso no encontrado." });
      return res.status(200).json({ data: await withViewUrl(item) });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  upload: async (req, res) => {
    const { type, title, description, order } = req.body;
    const file = req.file;

    if (!file) {
      return res.status(400).json({ error: "No se adjuntó ningún archivo." });
    }

    if (!type) {
      return res.status(400).json({ error: "El campo 'type' es requerido." });
    }

    // En la portada el título es el texto alternativo de la imagen (accesibilidad y SEO): obligatorio.
    if (type === "banner" && !String(title || "").trim()) {
      return res.status(400).json({ error: "La descripción de la imagen es obligatoria." });
    }

    try {
      const { url, error } = await storeFile(file, type);
      if (error) return res.status(400).json({ error });

      const media = await db.Media.create({
        title,
        description,
        type,
        order: order ? parseInt(order) : null,
        url,
      });

      return res.status(201).json({ data: media });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  update: async (req, res) => {
    try {
      const item = await db.Media.findByPk(req.params.id);
      if (!item) return res.status(400).json({ error: "Recurso no encontrado." });

      const { title, description, order, is_active } = req.body;
      const file = req.file;

      if (item.type === "banner" && title !== undefined && !String(title).trim()) {
        return res.status(400).json({ error: "La descripción de la imagen es obligatoria." });
      }

      const previousUrl = item.url;
      let url = previousUrl;

      // Primero se sube la nueva y se guarda; recién después se borra la anterior. Si algo falla en el
      // medio, el artículo sigue apuntando a una imagen que existe.
      if (file) {
        const stored = await storeFile(file, item.type);
        if (stored.error) return res.status(400).json({ error: stored.error });
        url = stored.url;
      }

      // Solo lo que vino: el body es multipart (todo llega como texto) y un campo ausente no se toca.
      const values = { url };
      if (title !== undefined) values.title = title;
      if (description !== undefined) values.description = description;
      if (order) values.order = parseInt(order);
      if (is_active !== undefined) values.is_active = is_active === true || is_active === "true";
      await item.update(values);
      if (url !== previousUrl) await deleteSiteImage(previousUrl);

      return res.status(200).json({ data: item });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  destroy: async (req, res) => {
    try {
      const item = await db.Media.findByPk(req.params.id);
      if (!item) return res.status(400).json({ error: "Recurso no encontrado." });

      // deleteSiteImage borra del bucket que corresponda (público o, para las viejas, el privado)
      await deleteSiteImage(item.url);
      await item.destroy();

      return res.status(200).json({ message: "Recurso eliminado correctamente." });
    } catch (error) {
      return sendServerError(res, error);
    }
  },

  reorder: async (req, res) => {
    const { orderedIds } = req.body;

    if (!Array.isArray(orderedIds) || orderedIds.length === 0) {
      return res.status(400).json({ error: "orderedIds debe ser un array con al menos un elemento." });
    }

    try {
      await Promise.all(
        orderedIds.map((id, index) =>
          db.Media.update({ order: index }, { where: { id } })
        )
      );
      return res.status(200).json({ message: "Orden actualizado correctamente." });
    } catch (error) {
      return sendServerError(res, error);
    }
  },
};