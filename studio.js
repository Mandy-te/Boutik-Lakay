/* ============================================================
   Konbit Market — studio photo et vidéo

   Deux outils pour l'équipe et les vendeurs :
   1. Détourer : enlever le fond d'une photo d'article et la poser
      sur un fond propre. Le calcul se fait SUR LE TÉLÉPHONE (modèle
      U²-Net, 4,5 Mo) : pas d'abonnement, pas de filigrane, et les
      photos ne partent nulle part tant qu'on ne les ajoute pas.
      On enlève le fond, on ne redessine jamais l'article : la photo
      doit rester ce que l'acheteur trouvera au comptoir.
   2. Fabriquer une vidéo de statut WhatsApp à partir des vraies
      photos de l'article, avec son prix et sa boutique.
   ============================================================ */
(function () {
  'use strict';

  const ORT_SOURCES = [
    { js: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/ort.min.js',
      wasm: 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/' },
    { js: 'https://cdnjs.cloudflare.com/ajax/libs/onnxruntime-web/1.20.1/ort.min.js',
      wasm: 'https://cdnjs.cloudflare.com/ajax/libs/onnxruntime-web/1.20.1/' }
  ];
  const MODELE = '/studio/u2netp.onnx';
  const ENTREE = 320;     // taille d'entrée du modèle
  const TRAVAIL = 1600;   // côté maximal de la photo traitée
  const SORTIE = 1200;    // côté de la photo carrée livrée : net à l'écran, léger en data

  const FONDS = [
    { id: 'blanc', nom: 'Blanc', c: '#FFFFFF' },
    { id: 'perle', nom: 'Gris perle', c: '#F1F1EE' },
    { id: 'creme', nom: 'Crème', c: '#F7F0E3' },
    { id: 'ciel', nom: 'Bleu Konbit', c: '#E4E8FB' },
    { id: 'soleil', nom: 'Jaune', c: '#FFF0C2' },
    { id: 'transparent', nom: 'Transparent', c: null }
  ];

  const el = function (id) { return document.getElementById(id); };
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function slug(s) {
    return String(s || 'article').normalize('NFD').replace(/[̀-ͯ]/g, '')
      .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'article';
  }
  function message(texte, genre) {
    el('msgGlobal').innerHTML = texte ? '<div class="msgS ' + (genre || 'info') + '">' + esc(texte) + '</div>' : '';
  }

  let reglage = { fond: 'blanc', cadrage: 'carre', ombre: true };
  let photos = [];
  let produit = null, connecte = false, langueV = 'ht';
  let compteur = 0;
  let appuye = null;      // photo dont on montre l'original pendant l'appui

  /* ---------- Modèle ---------------------------------------- */

  function chargerScript(src) {
    return new Promise(function (ok, ko) {
      const s = document.createElement('script');
      s.src = src; s.onload = ok;
      s.onerror = function () { ko(new Error('script')); };
      document.head.appendChild(s);
    });
  }

  let sessionP = null;
  function preparerModele() {
    if (sessionP) return sessionP;
    sessionP = (async function () {
      let derniere = null;
      for (let i = 0; i < ORT_SOURCES.length; i++) {
        const src = ORT_SOURCES[i];
        try {
          if (!window.ort) await chargerScript(src.js);
          window.ort.env.wasm.wasmPaths = src.wasm;
          window.ort.env.wasm.numThreads = 1;
          return await window.ort.InferenceSession.create(MODELE,
            { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
        } catch (e) { derniere = e; }
      }
      throw derniere || new Error('modèle');
    })();
    sessionP.catch(function () { sessionP = null; });
    return sessionP;
  }

  /* ---------- Images ---------------------------------------- */

  function toile(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }

  // Une photo de téléphone fait 4 000 px : on travaille à 1 600 au plus.
  async function versCanvas(blob) {
    const bmp = await createImageBitmap(blob);
    const k = Math.min(1, TRAVAIL / Math.max(bmp.width, bmp.height));
    const c = toile(Math.round(bmp.width * k), Math.round(bmp.height * k));
    const g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(bmp, 0, 0, c.width, c.height);
    if (bmp.close) bmp.close();
    return c;
  }

  // Courbe en S : le masque brut laisse un voile autour de l'article.
  const COURBE = (function () {
    const t = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) {
      let x = (v / 255 - 0.2) / 0.6;
      x = x < 0 ? 0 : (x > 1 ? 1 : x);
      t[v] = Math.round(255 * x * x * (3 - 2 * x));
    }
    return t;
  })();

  async function detourer(img) {
    const s = await preparerModele();
    const N = ENTREE * ENTREE;
    const petit = toile(ENTREE, ENTREE);
    const pg = petit.getContext('2d', { willReadFrequently: true });
    pg.imageSmoothingQuality = 'high';
    pg.drawImage(img, 0, 0, ENTREE, ENTREE);
    const px = pg.getImageData(0, 0, ENTREE, ENTREE).data;

    // Même préparation que l'entraînement du modèle : échelle sur le
    // pixel le plus clair, puis moyenne et écart-type d'ImageNet.
    let max = 1;
    for (let i = 0; i < px.length; i += 4) {
      if (px[i] > max) max = px[i];
      if (px[i + 1] > max) max = px[i + 1];
      if (px[i + 2] > max) max = px[i + 2];
    }
    const M = [0.485, 0.456, 0.406], S = [0.229, 0.224, 0.225];
    const d = new Float32Array(3 * N);
    for (let i = 0; i < N; i++) {
      for (let k = 0; k < 3; k++) d[k * N + i] = (px[i * 4 + k] / max - M[k]) / S[k];
    }
    const res = await s.run({ [s.inputNames[0]]: new window.ort.Tensor('float32', d, [1, 3, ENTREE, ENTREE]) });
    const m = res[s.outputNames[0]].data;
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < N; i++) { if (m[i] < lo) lo = m[i]; if (m[i] > hi) hi = m[i]; }

    // Le masque, d'abord en 320 × 320, puis agrandi à la taille de la photo.
    const mc = toile(ENTREE, ENTREE);
    const mg = mc.getContext('2d');
    const md = mg.createImageData(ENTREE, ENTREE);
    for (let i = 0; i < N; i++) md.data[i * 4 + 3] = Math.round(255 * (m[i] - lo) / (hi - lo + 1e-8));
    mg.putImageData(md, 0, 0);

    const W = img.width, H = img.height;
    const grand = toile(W, H);
    const gg = grand.getContext('2d', { willReadFrequently: true });
    gg.imageSmoothingQuality = 'high';
    gg.drawImage(mc, 0, 0, W, H);
    const gd = gg.getImageData(0, 0, W, H);
    const a = gd.data;
    let x0 = W, y0 = H, x1 = -1, y1 = -1;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const j = (y * W + x) * 4 + 3;
        const v = COURBE[a[j]];
        a[j] = v;
        if (v > 40) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
    gg.putImageData(gd, 0, 0);
    if (x1 < 0 || (x1 - x0 + 1) * (y1 - y0 + 1) < W * H * 0.01) throw new Error('vide');

    // La photo, gardée seulement là où le masque dit « article ».
    const cut = toile(W, H);
    const cg = cut.getContext('2d');
    cg.drawImage(img, 0, 0);
    cg.globalCompositeOperation = 'destination-in';
    cg.drawImage(grand, 0, 0);
    return { cut: cut, bbox: { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 } };
  }

  function composer(p) {
    const f = FONDS.filter(function (x) { return x.id === reglage.fond; })[0] || FONDS[0];
    const b = p.bbox;
    let c, x, y, w, h;
    if (reglage.cadrage === 'carre') {
      // Carré, l'article centré avec de l'air autour : toutes les fiches
      // du catalogue s'alignent, quel que soit le téléphone du vendeur.
      c = toile(SORTIE, SORTIE);
      const place = SORTIE * 0.82;
      const k = Math.min(place / b.w, place / b.h);
      w = b.w * k; h = b.h * k; x = (SORTIE - w) / 2; y = (SORTIE - h) / 2;
    } else {
      const marge = Math.round(Math.max(b.w, b.h) * 0.05);
      const k = Math.min(1, SORTIE / (Math.max(b.w, b.h) + 2 * marge));
      c = toile(Math.round((b.w + 2 * marge) * k), Math.round((b.h + 2 * marge) * k));
      w = b.w * k; h = b.h * k; x = marge * k; y = marge * k;
    }
    const g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    if (f.c) { g.fillStyle = f.c; g.fillRect(0, 0, c.width, c.height); }
    if (reglage.ombre) {
      g.shadowColor = 'rgba(20,22,28,0.22)';
      g.shadowBlur = Math.round(c.width * 0.035);
      g.shadowOffsetY = Math.round(c.width * 0.018);
    }
    g.drawImage(p.cut, b.x, b.y, b.w, b.h, x, y, w, h);
    const type = f.c ? 'image/jpeg' : 'image/png';
    return new Promise(function (ok) { c.toBlob(function (bl) { ok(bl); }, type, 0.88); });
  }

  async function recomposer(p) {
    const blob = await composer(p);
    if (p.url) URL.revokeObjectURL(p.url);
    p.blob = blob;
    p.url = URL.createObjectURL(blob);
    p.envoye = false;
  }

  /* ---------- File de travail -------------------------------- */

  // Une photo à la fois : sur un téléphone d'entrée de gamme, deux
  // détourages en même temps saturent la mémoire.
  let file = Promise.resolve();
  function enFile(fn) { file = file.then(fn, fn); return file; }

  function ajouterPhoto(blob, media) {
    const p = { id: 'p' + (++compteur), source: blob, media: media || null,
      origUrl: URL.createObjectURL(blob), etat: 'attente' };
    photos.push(p);
    rendreCartes();
    enFile(async function () {
      p.etat = 'calcul';
      rendreCartes();
      let attente = null;
      if (!sessionP) {
        attente = setTimeout(function () {
          message('Préparation du détourage : environ 15 Mo à télécharger une seule fois…');
        }, 400);
      }
      try {
        const c = await versCanvas(blob);
        const r = await detourer(c);
        p.cut = r.cut; p.bbox = r.bbox;
        await recomposer(p);
        p.etat = 'ok';
        message('');
      } catch (e) {
        p.etat = 'ko';
        p.erreur = e && e.message === 'vide'
          ? 'Article introuvable sur cette photo. Reprenez-la sur un fond uni.'
          : 'Détourage impossible. Vérifiez la connexion la première fois, puis réessayez.';
        if (e && e.message !== 'vide') message(p.erreur, 'ko');
      } finally {
        if (attente) clearTimeout(attente);
      }
      rendreCartes();
      rendreVideoPhotos();
    });
  }

  /* ---------- Rendu : photos -------------------------------- */

  function peutEnvoyer() { return !!(produit && connecte); }

  function nomFichier(p, ext) {
    return 'konbit-' + slug(produit ? produit.nom : 'article') + '-' + p.id.slice(1) + '.' + ext;
  }

  function carteHtml(p) {
    const f = FONDS.filter(function (x) { return x.id === reglage.fond; })[0];
    const ext = f && f.c ? 'jpg' : 'png';
    const montre = appuye === p.id;
    const fond = p.etat === 'ok' && !(f && f.c) && !montre ? ' damier' : '';
    let etat = '';
    if (p.etat === 'attente') etat = 'En attente…';
    if (p.etat === 'calcul') etat = 'Détourage…';
    if (p.etat === 'ko') etat = p.erreur;
    const img = p.etat === 'ok' && !montre ? p.url : p.origUrl;
    return '<div class="carte">' +
      '<div class="apercu' + fond + '" data-avant="' + p.id + '">' +
        '<img src="' + esc(img) + '" alt="' + (p.etat === 'ok' ? 'Photo détourée' : 'Photo d’origine') + '" draggable="false">' +
        (etat ? '<span class="etat">' + esc(etat) + '</span>' : '') +
        (montre ? '<span class="orig">Avant</span>' : '') +
      '</div>' +
      (p.etat === 'ok'
        ? '<div class="actions">' +
            '<a href="' + esc(p.url) + '" download="' + esc(nomFichier(p, ext)) + '">Télécharger</a>' +
            '<button data-partager="' + p.id + '">Partager</button>' +
            (peutEnvoyer()
              ? '<button class="large" data-envoyer="' + p.id + '"' + (p.envoye || p.envoi ? ' disabled' : '') + '>' +
                (p.envoye ? '✓ Dans l’article' : (p.envoi ? 'Envoi…' : (p.media ? 'Remplacer dans l’article' : 'Ajouter à l’article'))) +
                '</button>'
              : '') +
            '<span style="grid-column:1 / -1;font-size:11.5px;color:var(--ink-soft);text-align:center">Appuyez longtemps sur la photo pour voir l’avant</span>' +
          '</div>'
        : (p.etat === 'ko' ? '<div class="actions"><button class="large" data-retenter="' + p.id + '">Réessayer</button></div>' : '')) +
    '</div>';
  }

  function rendreCartes() {
    el('cartes').innerHTML = photos.map(carteHtml).join('');
    const restants = photos.filter(function (p) { return p.etat === 'ok' && !p.envoye; });
    const b = el('toutAjouter');
    b.hidden = !(peutEnvoyer() && restants.length > 1);
    b.textContent = 'Tout mettre dans l’article (' + restants.length + ')';
  }

  function rendreReglages() {
    el('fonds').innerHTML = FONDS.map(function (f) {
      return '<button data-fond="' + f.id + '" aria-pressed="' + (reglage.fond === f.id) + '" aria-label="' + f.nom +
        '" title="' + f.nom + '"' + (f.c ? ' style="background:' + f.c + '"' : ' class="damier"') + '></button>';
    }).join('');
    el('cadrages').innerHTML = [['carre', 'Carré'], ['serre', 'Serré']].map(function (x) {
      return '<button data-cadrage="' + x[0] + '" aria-pressed="' + (reglage.cadrage === x[0]) + '">' + x[1] + '</button>';
    }).join('');
    el('ombres').innerHTML = [[true, 'Douce'], [false, 'Aucune']].map(function (x) {
      return '<button data-ombre="' + x[0] + '" aria-pressed="' + (reglage.ombre === x[0]) + '">' + x[1] + '</button>';
    }).join('');
  }

  /* Deux réglages tapés coup sur coup lancent deux calculs : seul le
     dernier doit gagner, sinon la photo affichée ne suit pas le réglage. */
  let jeton = 0;
  async function changerReglage() {
    const j = ++jeton;
    rendreReglages();
    const prets = photos.filter(function (p) { return p.etat === 'ok'; });
    for (let i = 0; i < prets.length; i++) {
      const blob = await composer(prets[i]);
      if (j !== jeton) return;
      if (prets[i].url) URL.revokeObjectURL(prets[i].url);
      prets[i].blob = blob;
      prets[i].url = URL.createObjectURL(blob);
      prets[i].envoye = false;
    }
    rendreCartes();
  }

  /* ---------- Envoi dans l'article ---------------------------- */

  async function envoyer(p) {
    const fichier = new File([p.blob], nomFichier(p, p.blob.type === 'image/png' ? 'png' : 'jpg'), { type: p.blob.type });
    const images = (produit.medias || []).filter(function (m) { return (m.type || 'image') === 'image'; }).length;
    if (!p.media) {
      const refus = await OPS.verifierMedia(fichier, images, 0);
      if (refus) throw new Error(refus);
    }
    const neuf = await OPS.televerserMedia(produit.id, fichier, true);
    if (p.media) {
      /* Remplacer, c'est garder la place : la première photo est celle
         que tout le catalogue montre. La nouvelle prend le rang de
         l'ancienne, puis l'ancienne s'en va. */
      const ordre = p.media.ordre || 0;
      const r = await API.sb().from('medias').update({ ordre: ordre }).eq('id', neuf.id);
      if (r.error) throw r.error;
      await OPS.supprimerMedia(p.media);
      produit.medias = (produit.medias || []).filter(function (m) { return m.id !== p.media.id; });
      neuf.ordre = ordre;
    }
    produit.medias = (produit.medias || []).concat([neuf]);
    p.media = neuf;
    p.envoye = true;
  }

  async function envoyerUne(p) {
    if (!p || p.envoi || p.envoye) return;
    p.envoi = true;
    rendreCartes();
    try {
      await envoyer(p);
      message('Photo enregistrée dans l’article.', 'ok');
    } catch (e) {
      message((e && e.message) || 'Envoi impossible.', 'ko');
    } finally {
      p.envoi = false;
      rendreCartes();
    }
  }

  async function partagerFichier(blob, nom, titre) {
    const f = new File([blob], nom, { type: blob.type });
    if (navigator.canShare && navigator.canShare({ files: [f] })) {
      try { await navigator.share({ files: [f], title: titre }); } catch (e) {}
      return;
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = nom;
    document.body.appendChild(a); a.click(); a.remove();
  }

  async function chargerPhotosArticle() {
    const imgs = (produit.medias || []).filter(function (m) { return (m.type || 'image') === 'image'; })
      .sort(function (a, b) { return (a.ordre || 0) - (b.ordre || 0); });
    el('dejaArticle').disabled = true;
    for (let i = 0; i < imgs.length; i++) {
      try {
        const r = await fetch(API.photoUrl(imgs[i].chemin), { mode: 'cors' });
        if (!r.ok) throw new Error(String(r.status));
        ajouterPhoto(await r.blob(), imgs[i]);
      } catch (e) {
        message('Une photo de l’article n’a pas pu être chargée.', 'ko');
      }
    }
  }

  /* ---------- Vidéo de statut -------------------------------- */

  const TXT = {
    ht: { commande: 'Kòmande sou', retrait: 'Pran l nan kontwa Flashipping', paye: 'Ou peye apre w fin wè atik la', apartir: 'Apati' },
    fr: { commande: 'Commandez sur', retrait: 'Retrait au comptoir Flashipping', paye: 'Vous payez après avoir vu l’article', apartir: 'À partir de' }
  };
  const W = 720, H = 1280;
  const INTRO = 1.0, PAR = 2.3, OUTRO = 2.8;
  let prixDifferents = false;
  let videoUrl = null, videoBlob = null;

  function rendreLangue() {
    el('vLangue').innerHTML = [['ht', 'Kreyòl'], ['fr', 'Français']].map(function (x) {
      return '<button data-vlang="' + x[0] + '" aria-pressed="' + (langueV === x[0]) + '">' + x[1] + '</button>';
    }).join('');
  }

  // Les photos de la vidéo : les détourées d'abord, sinon celles de l'article.
  function sourcesVideo() {
    const pretes = photos.filter(function (p) { return p.etat === 'ok'; });
    if (pretes.length) {
      return Promise.resolve(pretes.slice(0, 4).map(function (p) {
        return { img: p.cut, bbox: p.bbox, decoupe: true, apercu: p.url };
      }));
    }
    const imgs = produit ? (produit.medias || []).filter(function (m) { return (m.type || 'image') === 'image'; })
      .sort(function (a, b) { return (a.ordre || 0) - (b.ordre || 0); }).slice(0, 4) : [];
    if (imgs.length) {
      return Promise.all(imgs.map(async function (m) {
        const r = await fetch(API.photoUrl(m.chemin), { mode: 'cors' });
        const c = await versCanvas(await r.blob());
        return { img: c, bbox: { x: 0, y: 0, w: c.width, h: c.height }, decoupe: false, apercu: API.photoUrl(m.chemin) };
      }));
    }
    const brutes = photos.filter(function (p) { return p.etat !== 'ko'; }).slice(0, 4);
    return Promise.all(brutes.map(async function (p) {
      const c = await versCanvas(p.source);
      return { img: c, bbox: { x: 0, y: 0, w: c.width, h: c.height }, decoupe: false, apercu: p.origUrl };
    }));
  }

  function rendreVideoPhotos() {
    const pretes = photos.filter(function (p) { return p.etat === 'ok'; });
    let src = pretes.map(function (p) { return p.url; });
    let note = 'Photos détourées de l’onglet Photos.';
    if (!src.length && produit) {
      src = (produit.medias || []).filter(function (m) { return (m.type || 'image') === 'image'; })
        .sort(function (a, b) { return (a.ordre || 0) - (b.ordre || 0); })
        .map(function (m) { return API.photoUrl(m.chemin); });
      note = 'Photos de l’article. Détourez-les d’abord pour un rendu plus net.';
    }
    if (!src.length) {
      src = photos.map(function (p) { return p.origUrl; });
      note = src.length ? 'Photos choisies.' : 'Ajoutez d’abord des photos dans l’onglet Photos.';
    }
    el('vPhotos').innerHTML = src.slice(0, 4).map(function (u) { return '<img src="' + esc(u) + '" alt="">'; }).join('');
    el('vNote').textContent = note + (src.length > 4 ? ' Les 4 premières seulement.' : '');
  }

  function borne(x) { return x < 0 ? 0 : (x > 1 ? 1 : x); }
  function doux(x) { x = borne(x); return 1 - Math.pow(1 - x, 3); }
  function rebond(x) {
    x = borne(x);
    const c1 = 1.70158, c3 = c1 + 1;
    return 1 + c3 * Math.pow(x - 1, 3) + c1 * Math.pow(x - 1, 2);
  }

  function arrondi(g, x, y, w, h, r) {
    g.beginPath();
    g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
  }

  function lignes(g, texte, largeur, max) {
    const mots = String(texte).split(/\s+/);
    const res = [];
    let l = '';
    mots.forEach(function (m) {
      const essai = l ? l + ' ' + m : m;
      if (g.measureText(essai).width > largeur && l) { res.push(l); l = m; } else l = essai;
    });
    if (l) res.push(l);
    if (res.length > max) { res.length = max; res[max - 1] = res[max - 1].replace(/\s*\S*$/, '') + '…'; }
    return res;
  }

  function dessinerPhoto(g, s, alpha, u, cx, cy, cw, ch) {
    g.save();
    g.globalAlpha = alpha;
    arrondi(g, cx, cy, cw, ch, 36);
    g.clip();
    if (s.decoupe) {
      g.fillStyle = '#FFFFFF';
      g.fillRect(cx, cy, cw, ch);
      const k = Math.min(cw * 0.8 / s.bbox.w, ch * 0.8 / s.bbox.h) * (0.97 + 0.05 * u);
      const w = s.bbox.w * k, h = s.bbox.h * k;
      g.shadowColor = 'rgba(20,22,28,0.22)'; g.shadowBlur = 28; g.shadowOffsetY = 14;
      g.drawImage(s.img, s.bbox.x, s.bbox.y, s.bbox.w, s.bbox.h,
        cx + (cw - w) / 2, cy + (ch - h) / 2 - 10 * (1 - u), w, h);
    } else {
      // Lent zoom avant, l'image remplit le cadre.
      const z = 1 + 0.07 * u;
      const k = Math.max(cw / s.img.width, ch / s.img.height) * z;
      const w = s.img.width * k, h = s.img.height * k;
      g.drawImage(s.img, cx + (cw - w) / 2, cy + (ch - h) / 2, w, h);
    }
    g.restore();
  }

  function dessiner(g, t, sc) {
    const n = sc.sources.length;
    const finPhotos = INTRO + n * PAR;
    g.save();
    g.fillStyle = '#1B2FA0';
    g.fillRect(0, 0, W, H);
    if (sc.motif) { g.fillStyle = sc.motif; g.fillRect(0, 0, W, H); }

    // L'auvent descend.
    const yA = -80 * (1 - doux(t / 0.6));
    for (let i = 0; i * 60 < W; i++) {
      g.fillStyle = i % 2 ? '#FFFFFF' : '#FFC531';
      g.beginPath();
      g.moveTo(i * 60, yA); g.lineTo(i * 60 + 60, yA); g.lineTo(i * 60 + 60, yA + 44);
      g.arc(i * 60 + 30, yA + 44, 30, 0, Math.PI);
      g.closePath(); g.fill();
    }

    // La marque.
    g.globalAlpha = doux((t - 0.2) / 0.5);
    g.textAlign = 'center'; g.textBaseline = 'alphabetic';
    g.font = '46px "Archivo Black", "Arial Black", sans-serif';
    const wK = g.measureText('Konbit ').width, wM = g.measureText('Market').width;
    const x0 = (W - wK - wM) / 2;
    g.textAlign = 'left';
    g.fillStyle = '#FFFFFF'; g.fillText('Konbit ', x0, 176);
    g.fillStyle = '#FFC531'; g.fillText('Market', x0 + wK, 176);
    g.globalAlpha = 1;

    // Le cadre photo, puis la conclusion.
    const cx = 70, cy = 228, cw = 580, ch = 600;
    const entree = doux((t - 0.5) / 0.6);
    const sortie = borne((t - finPhotos) / 0.45);
    if (entree > 0 && sortie < 1) {
      const tp = Math.max(0, t - INTRO);
      const i = Math.min(n - 1, Math.floor(tp / PAR));
      const u = borne((tp - i * PAR) / PAR);
      const k = 0.94 + 0.06 * entree;
      g.save();
      g.globalAlpha = entree * (1 - sortie);
      g.translate(W / 2, cy + ch / 2); g.scale(k, k); g.translate(-W / 2, -(cy + ch / 2));
      g.shadowColor = 'rgba(0,0,0,0.25)'; g.shadowBlur = 30; g.shadowOffsetY = 12;
      g.fillStyle = '#FFFFFF'; arrondi(g, cx, cy, cw, ch, 36); g.fill();
      g.shadowColor = 'transparent';
      const fondu = borne((tp - i * PAR) / 0.35);
      if (i > 0 && fondu < 1) dessinerPhoto(g, sc.sources[i - 1], 1, 1, cx, cy, cw, ch);
      dessinerPhoto(g, sc.sources[i], i > 0 ? fondu : 1, u, cx, cy, cw, ch);
      g.restore();
    }
    if (sortie > 0) {
      g.globalAlpha = doux((t - finPhotos - 0.2) / 0.5);
      g.textAlign = 'center';
      g.fillStyle = '#FFFFFF';
      g.font = '600 40px Archivo, Arial, sans-serif';
      g.fillText(sc.txt.commande, W / 2, 470);
      g.fillStyle = '#FFC531';
      g.font = '58px "Archivo Black", "Arial Black", sans-serif';
      g.fillText('konbitmarket.com', W / 2, 550);
      g.fillStyle = '#FFFFFF';
      g.font = '600 32px Archivo, Arial, sans-serif';
      g.fillText(sc.txt.retrait, W / 2, 680);
      g.fillStyle = '#D9DEFF';
      g.font = '28px Archivo, Arial, sans-serif';
      g.fillText(sc.txt.paye, W / 2, 730);
      g.globalAlpha = 1;
    }

    // Le nom, le prix, la boutique.
    const apparait = doux((t - 0.8) / 0.5);
    g.globalAlpha = apparait;
    g.textAlign = 'center';
    g.fillStyle = '#FFFFFF';
    g.font = '44px "Archivo Black", "Arial Black", sans-serif';
    const ls = lignes(g, sc.nom, 600, 2);
    ls.forEach(function (l, j) { g.fillText(l, W / 2, 900 + j * 52); });
    const yPrix = 900 + ls.length * 52 + 70;
    const pop = rebond((t - 1.0) / 0.5);
    if (pop > 0) {
      g.save();
      g.translate(W / 2, yPrix); g.scale(pop, pop);
      g.font = '56px "Archivo Black", "Arial Black", sans-serif';
      const wp = g.measureText(sc.prix).width;
      const pre = sc.apartir;
      g.font = '600 26px Archivo, Arial, sans-serif';
      const wpre = pre ? g.measureText(pre).width + 14 : 0;
      const lp = wp + wpre + 64;
      g.fillStyle = '#FFC531'; arrondi(g, -lp / 2, -56, lp, 92, 46); g.fill();
      g.fillStyle = '#14161C'; g.textAlign = 'left';
      if (pre) g.fillText(pre, -lp / 2 + 32, 4);
      g.font = '56px "Archivo Black", "Arial Black", sans-serif';
      g.fillText(sc.prix, -lp / 2 + 32 + wpre, 12);
      g.restore();
    }
    if (sc.boutique) {
      g.fillStyle = '#D9DEFF';
      g.font = '600 28px Archivo, Arial, sans-serif';
      g.textAlign = 'center';
      g.fillText(sc.boutique, W / 2, yPrix + 90);
    }
    g.restore();
  }

  function choisirFormat() {
    if (!window.MediaRecorder) return null;
    const essais = ['video/mp4;codecs=avc1.42E01E', 'video/mp4;codecs=avc1', 'video/mp4',
      'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
    for (let i = 0; i < essais.length; i++) {
      if (MediaRecorder.isTypeSupported(essais[i])) return essais[i];
    }
    return '';
  }

  function chargerMotif() {
    return new Promise(function (ok) {
      const i = new Image();
      i.onload = function () { ok(i); };
      i.onerror = function () { ok(null); };
      i.src = '/img/motif-marche.svg';
    });
  }

  async function fabriquer() {
    const bouton = el('fabriquer');
    const format = choisirFormat();
    if (format === null) { message('Ce navigateur ne sait pas enregistrer de vidéo. Ouvrez le studio dans Chrome.', 'ko'); return; }
    const nom = el('vNom').value.trim() || 'Article';
    const prixHtg = parseInt(String(el('vPrix').value).replace(/\D/g, ''), 10);
    bouton.disabled = true;
    bouton.textContent = 'Préparation…';
    message('');
    try {
      const sources = await sourcesVideo();
      if (!sources.length) throw new Error('Ajoutez d’abord des photos dans l’onglet Photos.');
      try {
        await Promise.all([document.fonts.load('46px "Archivo Black"'), document.fonts.load('600 30px Archivo'),
          document.fonts.load('30px Archivo')]);
      } catch (e) {}
      const motifImg = await chargerMotif();
      const t0c = el('toile');
      const g = t0c.getContext('2d');
      const sc = {
        sources: sources, nom: nom,
        prix: prixHtg ? new Intl.NumberFormat('fr-FR').format(prixHtg) + ' HTG' : '',
        apartir: prixDifferents ? TXT[langueV].apartir : '',
        boutique: el('vBoutique').value.trim(),
        txt: TXT[langueV],
        motif: motifImg ? g.createPattern(motifImg, 'repeat') : null
      };
      const duree = INTRO + sources.length * PAR + OUTRO;
      el('scene').hidden = false;
      el('resultat').hidden = true;
      dessiner(g, 0, sc);

      const flux = t0c.captureStream(30);
      const opts = { videoBitsPerSecond: 3000000 };
      if (format) opts.mimeType = format;
      const rec = new MediaRecorder(flux, opts);
      const morceaux = [];
      rec.ondataavailable = function (e) { if (e.data && e.data.size) morceaux.push(e.data); };
      const fini = new Promise(function (ok) { rec.onstop = ok; });
      rec.start(250);
      bouton.textContent = 'Enregistrement…';
      const debut = performance.now();
      await new Promise(function (ok) {
        function pas() {
          const t = (performance.now() - debut) / 1000;
          dessiner(g, Math.min(t, duree), sc);
          if (t < duree) requestAnimationFrame(pas); else ok();
        }
        requestAnimationFrame(pas);
      });
      rec.stop();
      await fini;
      const type = (rec.mimeType || format || 'video/webm').split(';')[0];
      videoBlob = new Blob(morceaux, { type: type });
      if (videoUrl) URL.revokeObjectURL(videoUrl);
      videoUrl = URL.createObjectURL(videoBlob);
      const ext = type.indexOf('mp4') !== -1 ? 'mp4' : 'webm';
      el('lecteur').src = videoUrl;
      el('telecharger').href = videoUrl;
      el('telecharger').download = 'konbit-' + slug(nom) + '-statut.' + ext;
      el('formatNote').textContent = ext === 'mp4'
        ? 'Vidéo MP4 de ' + Math.round(duree) + ' secondes, ' + (videoBlob.size / 1048576).toFixed(1) + ' Mo : prête pour WhatsApp.'
        : 'Ce téléphone a produit un fichier WebM. Si WhatsApp le refuse, refaites la vidéo dans Chrome à jour sur Android.';
      el('scene').hidden = true;
      el('resultat').hidden = false;
    } catch (e) {
      message((e && e.message) || 'Vidéo impossible.', 'ko');
      el('scene').hidden = true;
    } finally {
      bouton.disabled = false;
      bouton.textContent = 'Fabriquer la vidéo';
    }
  }

  /* ---------- Événements ------------------------------------ */

  function onglet(video) {
    el('ongPhotos').setAttribute('aria-pressed', !video);
    el('ongVideo').setAttribute('aria-pressed', video);
    el('zonePhotos').hidden = video;
    el('zoneVideo').hidden = !video;
    if (video) rendreVideoPhotos();
  }

  el('ongPhotos').addEventListener('click', function () { onglet(false); });
  el('ongVideo').addEventListener('click', function () { onglet(true); });

  el('fichiers').addEventListener('change', function (ev) {
    Array.prototype.forEach.call(ev.target.files || [], function (f) {
      if (f.type && f.type.indexOf('image/') === 0) ajouterPhoto(f, null);
    });
    ev.target.value = '';
  });

  el('dejaArticle').addEventListener('click', chargerPhotosArticle);
  el('fabriquer').addEventListener('click', fabriquer);
  el('partagerV').addEventListener('click', function () {
    if (videoBlob) partagerFichier(videoBlob, el('telecharger').download, el('vNom').value || 'Konbit Market');
  });
  el('toutAjouter').addEventListener('click', async function () {
    const b = el('toutAjouter');
    b.disabled = true;
    const liste = photos.filter(function (p) { return p.etat === 'ok' && !p.envoye; });
    for (let i = 0; i < liste.length; i++) await envoyerUne(liste[i]);
    b.disabled = false;
  });

  document.addEventListener('click', function (ev) {
    const c = ev.target.closest ? ev.target.closest('button') : null;
    if (!c) return;
    if (c.hasAttribute('data-fond')) { reglage.fond = c.getAttribute('data-fond'); changerReglage(); return; }
    if (c.hasAttribute('data-cadrage')) { reglage.cadrage = c.getAttribute('data-cadrage'); changerReglage(); return; }
    if (c.hasAttribute('data-ombre')) { reglage.ombre = c.getAttribute('data-ombre') === 'true'; changerReglage(); return; }
    if (c.hasAttribute('data-vlang')) { langueV = c.getAttribute('data-vlang'); rendreLangue(); return; }
    const trouver = function (attr) {
      const id = c.getAttribute(attr);
      return photos.filter(function (p) { return p.id === id; })[0];
    };
    if (c.hasAttribute('data-envoyer')) { envoyerUne(trouver('data-envoyer')); return; }
    if (c.hasAttribute('data-partager')) {
      const p = trouver('data-partager');
      if (p) partagerFichier(p.blob, nomFichier(p, p.blob.type === 'image/png' ? 'png' : 'jpg'),
        produit ? produit.nom : 'Konbit Market');
      return;
    }
    if (c.hasAttribute('data-retenter')) {
      const p = trouver('data-retenter');
      if (!p) return;
      photos = photos.filter(function (x) { return x !== p; });
      ajouterPhoto(p.source, p.media);
    }
  });

  // Appui long sur une photo détourée : on revoit l'original.
  function avant(ev) {
    const z = ev.target.closest ? ev.target.closest('[data-avant]') : null;
    if (!z) return;
    const p = photos.filter(function (x) { return x.id === z.getAttribute('data-avant'); })[0];
    if (!p || p.etat !== 'ok') return;
    appuye = p.id;
    rendreCartes();
  }
  function lacher() {
    if (!appuye) return;
    appuye = null;
    rendreCartes();
  }
  document.addEventListener('pointerdown', avant);
  ['pointerup', 'pointercancel'].forEach(function (n) { document.addEventListener(n, lacher); });
  document.addEventListener('contextmenu', function (ev) {
    if (ev.target.closest && ev.target.closest('[data-avant]')) ev.preventDefault();
  });

  /* ---------- Démarrage ------------------------------------- */

  (async function demarrer() {
    rendreReglages();
    rendreLangue();
    rendreCartes();
    try {
      const ref = document.referrer ? new URL(document.referrer) : null;
      if (ref && ref.origin === location.origin) {
        el('retour').addEventListener('click', function (ev) { ev.preventDefault(); history.back(); });
      }
    } catch (e) {}

    const id = new URLSearchParams(location.search).get('produit');
    try {
      if (window.API && API.pret()) {
        connecte = !!(await API.session());
        if (id) {
          const r = await API.sb().from('produits')
            .select('id, nom, prix, statut, b:boutiques(nom, commune), variantes(prix, stock), ' +
                    'medias(id, chemin, ordre, type, mime)')
            .eq('id', id).maybeSingle();
          if (r && r.data) produit = r.data;
        }
      }
    } catch (e) { /* hors ligne : les outils marchent quand même */ }

    if (produit) {
      el('sousTitre').textContent = produit.nom;
      el('vNom').value = produit.nom;
      const vs = (produit.variantes || []).filter(function (v) { return v.stock > 0; });
      const prix = (vs.length ? vs : [{}]).map(function (v) { return v.prix || produit.prix; });
      const min = Math.min.apply(null, prix);
      prixDifferents = prix.some(function (x) { return x !== min; });
      el('vPrix').value = String(Math.round(min / 100));
      el('vBoutique').value = produit.b ? produit.b.nom + (produit.b.commune ? ' · ' + produit.b.commune : '') : '';
      const n = (produit.medias || []).filter(function (m) { return (m.type || 'image') === 'image'; }).length;
      if (n) {
        el('dejaArticle').hidden = false;
        el('dejaArticle').textContent = 'Détourer les ' + n + ' photo' + (n > 1 ? 's' : '') + ' de l’article';
      }
      if (!connecte) {
        message('Connectez-vous à votre espace pour enregistrer les photos dans l’article. ' +
          'Vous pouvez déjà les télécharger.', 'info');
      }
    } else if (id) {
      message('Article introuvable. Ouvrez le studio depuis la fiche de l’article, une fois connecté.', 'info');
    }
    rendreCartes();
    rendreVideoPhotos();
  })();
})();
