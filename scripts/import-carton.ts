/**
 * Import des pancartes de carton-manif.fr dans PanCards.
 *
 * Usage : npm run import:carton [-- chemin/vers/fichier.csv] [--essai]
 *   - Par défaut lit scripts/data/carton-wikimedia.csv (photos sous licence libre
 *     Wikimedia uniquement, doublons déjà retirés).
 *   - --essai : n'envoie rien, affiche seulement ce qui serait importé.
 *
 * Chaque pancarte devient une carte publiée :
 *   - description = texte de la pancarte
 *   - extra_info  = lieu, date, mouvement, crédit photo et crédit Carton
 * Le script peut être relancé sans risque : les cartes déjà importées
 * (même nom de fichier ou même texte) sont ignorées.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import dotenv from 'dotenv';
import sharp from 'sharp';
import { createClient } from '@supabase/supabase-js';

dotenv.config();

const SUPABASE_URL = process.env.VITE_SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const BUCKET_NAME = 'pancartes';
const DEFAULT_CSV = path.resolve(process.cwd(), 'scripts/data/carton-wikimedia.csv');

const args = process.argv.slice(2);
const DRY_RUN = args.includes('--essai');
const CSV_PATH = path.resolve(args.find((a) => !a.startsWith('--')) ?? DEFAULT_CSV);

type Row = {
  image: string;
  citation: string;
  ville: string;
  departement: string;
  date: string;
  date_iso: string;
  mouvement: string;
  credit_photo: string;
  page: string;
};

/** Lecture d'un CSV séparé par « ; » avec guillemets (format exporté par Carton). */
function parseCsv(text: string): Row[] {
  const rows: string[][] = [];
  let field = '';
  let row: string[] = [];
  let inQuotes = false;
  const src = text.replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (inQuotes) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i++;
        } else inQuotes = false;
      } else field += c;
    } else if (c === '"') inQuotes = true;
    else if (c === ';') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(field);
      field = '';
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((v) => v !== '')) rows.push(row);

  const [header, ...data] = rows;
  return data.map((values) => {
    const obj: Record<string, string> = {};
    header.forEach((h, idx) => (obj[h.trim()] = (values[idx] ?? '').trim()));
    return obj as Row;
  });
}

/** Texte simplifié pour repérer les doublons (sans accents, ponctuation ni casse). */
function normalize(s: string | null | undefined): string {
  return (s ?? '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

function pageId(row: Row): string {
  const id = row.page.split('/').filter(Boolean).pop() ?? '';
  return id.replace(/[^a-zA-Z0-9_-]/g, '_');
}

function buildExtraInfo(row: Row): string {
  const lieu = row.departement ? `${row.ville} (${row.departement})` : row.ville;
  const lines = [
    [lieu, row.date].filter(Boolean).join(' · '),
    row.mouvement,
    row.credit_photo,
    `Transcription : Carton, ${row.page.replace(/^https?:\/\//, '')} (CC BY-NC-SA 4.0)`,
  ];
  return lines.filter(Boolean).join('\n');
}

async function main() {
  if (!DRY_RUN && (!SUPABASE_URL || !SERVICE_ROLE_KEY)) {
    console.error(
      'Erreur : VITE_SUPABASE_URL et SUPABASE_SERVICE_ROLE_KEY doivent être définis dans .env'
    );
    process.exit(1);
  }

  const rows = parseCsv(await fs.readFile(CSV_PATH, 'utf-8'));
  console.log(`${rows.length} pancartes lues dans ${CSV_PATH}`);

  const unlicensed = rows.filter((r) => !r.credit_photo);
  if (unlicensed.length > 0) {
    console.warn(
      `Attention : ${unlicensed.length} lignes n'ont pas de crédit photo (photos déposées sur Carton, ` +
        `sans licence de réutilisation). Elles seront importées quand même.`
    );
  }

  const existingNames = new Set<string>();
  const existingTexts = new Set<string>();
  const supabase =
    SUPABASE_URL && SERVICE_ROLE_KEY
      ? createClient(SUPABASE_URL, SERVICE_ROLE_KEY, { auth: { persistSession: false } })
      : null;

  if (supabase) {
    const { data, error } = await supabase
      .from('cards')
      .select('original_filename, description');
    if (error) {
      console.error('Erreur lors de la lecture de la table cards :', error.message);
      process.exit(1);
    }
    for (const c of data ?? []) {
      existingNames.add(c.original_filename.toLowerCase());
      const t = normalize(c.description);
      if (t) existingTexts.add(t);
    }
    console.log(`${data?.length ?? 0} cartes déjà dans PanCards.\n`);
  }

  let imported = 0;
  let skipped = 0;
  const failed: { page: string; reason: string }[] = [];
  const seenImages = new Set<string>();

  for (const row of rows) {
    const id = pageId(row);
    const filename = `carton-${id}.jpg`;
    const text = normalize(row.citation);

    if (
      !id ||
      existingNames.has(filename.toLowerCase()) ||
      (text && existingTexts.has(text)) ||
      seenImages.has(row.image)
    ) {
      skipped++;
      console.log(`[IGNORÉ - DOUBLON] ${row.page}`);
      continue;
    }
    seenImages.add(row.image);
    if (text) existingTexts.add(text);

    if (DRY_RUN || !supabase) {
      imported++;
      console.log(`[ESSAI] ${filename} : ${row.citation}`);
      continue;
    }

    try {
      const res = await fetch(row.image);
      if (!res.ok) throw new Error(`Téléchargement échoué (HTTP ${res.status})`);
      const original = Buffer.from(await res.arrayBuffer());

      // Original ré-encodé en JPEG (format uniforme), miniature 480 px
      const image = await sharp(original).rotate().jpeg({ quality: 88 }).toBuffer();
      const thumb = await sharp(original)
        .rotate()
        .resize({ width: 480, withoutEnlargement: true })
        .jpeg({ quality: 80, progressive: true })
        .toBuffer();

      const originalPath = `originals/carton-${id}.jpg`;
      const thumbPath = `thumbs/carton-${id}_thumb.jpg`;

      const up1 = await supabase.storage
        .from(BUCKET_NAME)
        .upload(originalPath, image, { contentType: 'image/jpeg', upsert: true });
      if (up1.error) throw new Error(`Upload original échoué : ${up1.error.message}`);

      const up2 = await supabase.storage
        .from(BUCKET_NAME)
        .upload(thumbPath, thumb, { contentType: 'image/jpeg', upsert: true });
      if (up2.error) throw new Error(`Upload miniature échoué : ${up2.error.message}`);

      const imageUrl = supabase.storage.from(BUCKET_NAME).getPublicUrl(originalPath).data.publicUrl;
      const thumbUrl = supabase.storage.from(BUCKET_NAME).getPublicUrl(thumbPath).data.publicUrl;

      const { error: insertError } = await supabase.from('cards').insert({
        original_filename: filename,
        image_url: imageUrl,
        thumb_url: thumbUrl,
        description: row.citation || null,
        extra_info: buildExtraInfo(row),
        status: 'published',
        published_at: new Date().toISOString(),
      });
      if (insertError) throw new Error(`Insertion BDD échouée : ${insertError.message}`);

      imported++;
      console.log(`[IMPORTÉ] ${filename} : ${row.citation}`);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      failed.push({ page: row.page, reason });
      console.error(`[ÉCHEC] ${row.page} -> ${reason}`);
    }
  }

  console.log('\n========================================');
  console.log(DRY_RUN ? 'RÉSUMÉ (ESSAI, rien envoyé)' : 'RÉSUMÉ DE L’IMPORTATION');
  console.log(`- ${DRY_RUN ? 'À importer' : 'Importées'} : ${imported}`);
  console.log(`- Ignorées (doublons) : ${skipped}`);
  console.log(`- Échecs : ${failed.length}`);
  for (const f of failed) console.log(`  * ${f.page} : ${f.reason}`);
  console.log('========================================');
}

main();
