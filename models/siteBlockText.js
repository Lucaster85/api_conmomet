"use strict";
const { Model, DataTypes } = require("sequelize");
const sequelize = require("../config/sequelize");

// Texto editable de un bloque de la landing pública (FLOWS.md §86). La estructura del sitio vive en el
// landing.json de la marca (frontend); acá solo se guarda lo que el cliente pisa: `content` lleva únicamente los
// campos que cambió, y el frontend los mezcla campo por campo sobre el contenido del manifiesto.
//
// `content` es JSON y no una columna por campo porque el shape depende del tipo de bloque. No es el key-value
// genérico que descarta systemSetting.js: las claves son los tipos de bloque, un conjunto cerrado y validado.
// Sin paranoid: no hay baja de bloques, solo `is_visible`.
module.exports = () => {
  class SiteBlockText extends Model {}
  SiteBlockText.init(
    {
      block_type: { type: DataTypes.STRING(40), allowNull: false, unique: true },
      content: { type: DataTypes.JSON, allowNull: false, defaultValue: {} },
      is_visible: { type: DataTypes.BOOLEAN, allowNull: false, defaultValue: true },
    },
    {
      sequelize,
      modelName: "SiteBlockText",
      tableName: "SiteBlockTexts",
      timestamps: true,
      underscored: true,
    }
  );
  return SiteBlockText;
};
