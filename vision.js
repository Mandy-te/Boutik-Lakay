/* ============================================================
   Konbit Market — reconnaissance d'image (recherche par photo)

   Chaque photo d'article reçoit une EMPREINTE : 1 280 nombres qui
   résument ce qu'on voit (forme, matière, couleur, motif). Deux
   photos du même genre d'article ont des empreintes proches, même
   prises par deux téléphones différents, sous un autre angle.

   - Le vendeur, l'agent ou l'équipe calcule l'empreinte au moment
     où il envoie la photo (voir OPS.televerserMedia), et la range
     dans medias.empreinte.
   - L'acheteur calcule l'empreinte de SA photo, sur son téléphone,
     et la base lui renvoie les articles les plus proches
     (fonction recherche_photo).

   Le calcul se fait toujours sur le téléphone : aucune photo
   d'acheteur ne part sur un serveur, et rien ne coûte à l'usage.
   Modèle : MobileNetV2 int8 (ONNX Model Zoo, Apache 2.0), 3,6 Mo.

   IMPORTANT : si on change le modèle ou la préparation des images
   ci-dessous, changer aussi VERSION. Les anciennes empreintes ne sont
   alors plus comparées, et le bouton « Indexer » de la gestion les
   recalcule.
   ============================================================ */
const VISION = (function () {
  'use strict';

  const VERSION = 'mnv2-int8-v1';
  const MODELE = '/vision/mnv2-int8.onnx';
  const SORTIE = '464_quantized';   // la couche juste avant le classement
  const ORT_SOURCES = [
    { js: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.min.js',
      wasm: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/' },
    { js: 'https://cdnjs.cloudflare.com/ajax/libs/onnxruntime-web/1.20.1/ort.min.js',
      wasm: 'https://cdnjs.cloudflare.com/ajax/libs/onnxruntime-web/1.20.1/' }
  ];
  const TAILLE = 224;

  function chargerScript(src) {
    return new Promise(function (ok, ko) {
      const s = document.createElement('script');
      s.src = src; s.onload = ok;
      s.onerror = function () { ko(new Error('script')); };
      document.head.appendChild(s);
    });
  }

  let sessionP = null;
  function preparer() {
    if (sessionP) return sessionP;
    sessionP = (async function () {
      let derniere = null;
      for (let i = 0; i < ORT_SOURCES.length; i++) {
        const src = ORT_SOURCES[i];
        try {
          if (!window.ort) await chargerScript(src.js);
          window.ort.env.wasm.wasmPaths = src.wasm;
          window.ort.env.wasm.numThreads = 1;
          const s = await window.ort.InferenceSession.create(MODELE,
            { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
          try { localStorage.setItem('bl:visionPret', '1'); } catch (e) {}
          return s;
        } catch (e) { derniere = e; }
      }
      throw derniere || new Error('modèle');
    })();
    sessionP.catch(function () { sessionP = null; });
    return sessionP;
  }

  // Le modèle est-il déjà sur ce téléphone ? Sert à prévenir avant
  // de faire télécharger quelques Mo à quelqu'un qui compte sa data.
  function dejaPret() {
    try { return localStorage.getItem('bl:visionPret') === '1'; } catch (e) { return false; }
  }

  function toile(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }

  /* Retire les bandes unies autour de l'image : barres noires d'une
     capture d'écran WhatsApp, marges blanches d'une photo détourée.
     Sans ça, une capture de notre propre photo ne la retrouve pas :
     les barres pèsent plus que l'article dans l'empreinte. */
  function rogner(d, w, h) {
    const TOL = 14;
    function uniLigne(y, x0, x1) { return ecart(function (x) { return (y * w + x) * 4; }, x0, x1); }
    function uniColonne(x, y0, y1) { return ecart(function (y) { return (y * w + x) * 4; }, y0, y1); }
    function ecart(idx, a, b) {
      const n = b - a;
      if (n <= 0) return true;
      for (let k = 0; k < 3; k++) {
        let s = 0, s2 = 0;
        for (let i = a; i < b; i++) { const v = d[idx(i) + k]; s += v; s2 += v * v; }
        const m = s / n;
        if (Math.sqrt(Math.max(0, s2 / n - m * m)) >= TOL) return false;
      }
      return true;
    }
    let t = 0, b = h, l = 0, r = w;
    while (t < b - 8 && uniLigne(t, l, r)) t++;
    while (b - 1 > t + 8 && uniLigne(b - 1, l, r)) b--;
    while (l < r - 8 && uniColonne(l, t, b)) l++;
    while (r - 1 > l + 8 && uniColonne(r - 1, t, b)) r--;
    if ((b - t) * (r - l) < 0.15 * w * h) return { x: 0, y: 0, w: w, h: h };
    return { x: l, y: t, w: r - l, h: b - t };
  }

  // Une source (fichier, image, canvas) → l'entrée du modèle.
  async function entree(source) {
    let img = source, fermer = false;
    if (source instanceof Blob) { img = await createImageBitmap(source); fermer = true; }
    const W0 = img.width, H0 = img.height;
    // Le rognage se mesure sur une version réduite : 512 px suffisent.
    const k = Math.min(1, 512 / Math.max(W0, H0));
    const w = Math.max(1, Math.round(W0 * k)), h = Math.max(1, Math.round(H0 * k));
    const petit = toile(w, h);
    const pg = petit.getContext('2d', { willReadFrequently: true });
    pg.imageSmoothingQuality = 'high';
    pg.drawImage(img, 0, 0, w, h);
    if (fermer && img.close) img.close();
    const z = rogner(pg.getImageData(0, 0, w, h).data, w, h);

    // Carré sur fond blanc, l'image entière dedans : un article
    // photographié en longueur n'est pas coupé.
    const c = toile(TAILLE, TAILLE);
    const g = c.getContext('2d', { willReadFrequently: true });
    g.fillStyle = '#FFFFFF';
    g.fillRect(0, 0, TAILLE, TAILLE);
    g.imageSmoothingQuality = 'high';
    const e = TAILLE / Math.max(z.w, z.h);
    const dw = z.w * e, dh = z.h * e;
    g.drawImage(petit, z.x, z.y, z.w, z.h, (TAILLE - dw) / 2, (TAILLE - dh) / 2, dw, dh);
    const px = g.getImageData(0, 0, TAILLE, TAILLE).data;

    const N = TAILLE * TAILLE;
    const M = [0.485, 0.456, 0.406], S = [0.229, 0.224, 0.225];
    const x = new Float32Array(3 * N);
    for (let i = 0; i < N; i++) {
      for (let kk = 0; kk < 3; kk++) x[kk * N + i] = (px[i * 4 + kk] / 255 - M[kk]) / S[kk];
    }
    return x;
  }

  // L'empreinte d'une image : 1 280 nombres, de longueur 1.
  async function empreinte(source) {
    const s = await preparer();
    const x = await entree(source);
    const res = await s.run({ [s.inputNames[0]]: new window.ort.Tensor('float32', x, [1, 3, TAILLE, TAILLE]) });
    const q = res[SORTIE].data;
    const v = new Float32Array(q.length);
    let n = 0;
    // Racine carrée : quelques canaux très forts écrasaient le reste.
    for (let i = 0; i < q.length; i++) { v[i] = Math.sqrt(q[i]); n += v[i] * v[i]; }
    n = Math.sqrt(n) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= n;
    return v;
  }

  function enTexte(v) {
    let s = '[';
    for (let i = 0; i < v.length; i++) s += (i ? ',' : '') + v[i].toFixed(5);
    return s + ']';
  }

  // Côté acheteur : sa photo → [{ produit, ressemblance }], du plus proche au moins proche.
  async function chercher(source, n) {
    const v = await empreinte(source);
    const r = await API.sb().rpc('recherche_photo', { q: enTexte(v), modele: VERSION, n: n || 24 });
    if (r.error) throw r.error;
    return r.data || [];
  }

  // Côté vendeur et équipe : range l'empreinte d'une photo d'article.
  async function indexer(mediaId, source) {
    const v = await empreinte(source);
    const r = await API.sb().from('medias')
      .update({ empreinte: enTexte(v), empreinte_modele: VERSION }).eq('id', mediaId);
    if (r.error) throw r.error;
  }

  /* À l'envoi d'une photo, l'empreinte se calcule après coup, une à
     la fois : l'envoi ne doit jamais attendre ni échouer à cause
     d'elle. Si elle rate (réseau, vieux téléphone), le rattrapage
     de la gestion la refera. */
  let file = Promise.resolve();
  function indexerPlusTard(mediaId, source) {
    file = file.then(function () {
      return indexer(mediaId, source).catch(function () {});
    });
    return file;
  }

  // Gestion : combien de photos la recherche ne connaît pas encore.
  async function aIndexer() {
    const r = await API.sb().rpc('photos_sans_empreinte', { modele: VERSION, n: 200 });
    if (r.error) throw r.error;
    return r.data || [];
  }

  // Gestion : calcule toutes les empreintes manquantes.
  async function rattraper(avance) {
    const liste = await aIndexer();
    let faits = 0, rates = 0;
    for (let i = 0; i < liste.length; i++) {
      try {
        const rep = await fetch(API.photoUrl(liste[i].chemin), { mode: 'cors' });
        if (!rep.ok) throw new Error(String(rep.status));
        await indexer(liste[i].id, await rep.blob());
        faits++;
      } catch (e) { rates++; }
      if (avance) avance(faits, rates, liste.length);
    }
    return { faits: faits, rates: rates, total: liste.length };
  }

  return {
    VERSION: VERSION, preparer: preparer, dejaPret: dejaPret, empreinte: empreinte,
    chercher: chercher, indexer: indexer, indexerPlusTard: indexerPlusTard,
    aIndexer: aIndexer, rattraper: rattraper
  };
})();

// Une déclaration `const` ne crée pas de propriété sur window : les
// autres fichiers testent `window.VISION` pour savoir si le module est là.
window.VISION = VISION;
