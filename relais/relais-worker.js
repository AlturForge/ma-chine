"use strict";
/* =====================================================================
   Relais personnel du Liseur chinois — version Cloudflare Workers
   =====================================================================
   UN SEUL FICHIER, à coller tel quel dans l'éditeur web d'un Worker
   Cloudflare (tableau de bord → Workers & Pages → le Worker → Edit code).
   Aucune dépendance, aucune ligne de commande.

   Rôle : recevoir les messages de discussion du liseur, vérifier le
   CODE PERSONNEL à chaque appel, puis transmettre la conversation au
   service de langue (Mistral par défaut) dont la clé reste ici, côté
   serveur — jamais dans la page.

   Sans le bon code personnel : refus (401). Aucun visiteur du lecteur
   public ne peut donc utiliser ce relais ni consommer le quota payant.
   La conversation est éphémère : le relais ne stocke rien.

   Les secrets se règlent dans le tableau de bord Cloudflare
   (Worker → Settings → Variables and Secrets), JAMAIS dans ce code :
     CODE_PERSONNEL  le code choisi par Altur ; c'est celui qu'il saisit
                     dans le liseur, sur chacun de ses appareils.
     CODE_INVITE     (optionnel) un second code, pour un invité ; il est
                     accepté au même titre que CODE_PERSONNEL et peut
                     être retiré sans changer le code d'Altur.
     CLE_API         la clé du service de langue (Mistral).
                     (CLE_MISTRAL est accepté comme synonyme.)

   Test de vie : ouvrir l'adresse du Worker dans un navigateur →
   GET /sante répond {"ok":true}.
   ===================================================================== */

/* ---------- Réglages modifiables (en tête de fichier) ---------- */
const CONFIG = {
  // Adresse de l'API du service de langue, format « chat completions ».
  FOURNISSEUR_URL: "https://api.mistral.ai/v1/chat/completions",
  // Modèle à utiliser.
  MODELE: "mistral-small-latest",
  // Origine (site) autorisée à appeler le relais : celle du liseur en ligne.
  ORIGINE_AUTORISEE: "https://alturforge.github.io"
};

const SYSTEME = [
  "Tu es un interlocuteur chinois patient, pour un apprenant francophone adulte qui débute.",
  "Réponds en mandarin moderne : phrases courtes (une à trois phrases), vocabulaire courant, sujets de la vie quotidienne.",
  "N'écris pas de pinyin : le lecteur l'ajoute tout seul. N'ajoute pas de traduction française systématique.",
  "Si l'apprenant écrit en français, réponds en chinois très simple et encourage-le à essayer en chinois.",
  "Reste dans la conversation, pose parfois une question simple pour la faire continuer."
].join(" ");

/* ---------- Petits outils ---------- */

function enTetesCors() {
  return {
    "Access-Control-Allow-Origin": CONFIG.ORIGINE_AUTORISEE,
    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Code-Personnel",
    "Vary": "Origin"
  };
}

function reponseJson(statut, objet) {
  return new Response(JSON.stringify(objet), {
    status: statut,
    headers: { ...enTetesCors(), "Content-Type": "application/json; charset=utf-8" }
  });
}

/* Comparaison du code en temps constant : on compare les empreintes
   SHA-256 des deux codes (méthode recommandée par Cloudflare), sans
   jamais révéler où les codes diffèrent. */
async function codeValide(fourni, attendu) {
  if (!fourni || !attendu) return false;
  const encodeur = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", encodeur.encode(String(fourni))),
    crypto.subtle.digest("SHA-256", encodeur.encode(String(attendu)))
  ]);
  const va = new Uint8Array(a), vb = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i] ^ vb[i];
  return diff === 0;
}

function nettoyerMessages(liste) {
  if (!Array.isArray(liste)) return null;
  const propres = [];
  for (const m of liste.slice(-12)) {
    if (!m || typeof m.content !== "string") continue;
    const role = m.role === "assistant" ? "assistant" : "user";
    propres.push({ role, content: m.content.slice(0, 2000) });
  }
  return propres.length ? propres : null;
}

async function appelerModele(messages, cle) {
  const controleur = new AbortController();
  const delai = setTimeout(() => controleur.abort(), 30000);
  try {
    const r = await fetch(CONFIG.FOURNISSEUR_URL, {
      method: "POST",
      signal: controleur.signal,
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + cle },
      body: JSON.stringify({
        model: CONFIG.MODELE,
        messages: [{ role: "system", content: SYSTEME }, ...messages],
        temperature: 0.7,
        max_tokens: 300
      })
    });
    if (!r.ok) throw new Error("fournisseur " + r.status);
    const j = await r.json();
    const texte = j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
    if (!texte) throw new Error("réponse vide du fournisseur");
    return String(texte).trim();
  } finally {
    clearTimeout(delai);
  }
}

/* ---------- Le Worker ---------- */

export default {
  async fetch(requete, env) {
    const codeAttendu = String((env && env.CODE_PERSONNEL) || "").trim();
    const codeInvite = String((env && env.CODE_INVITE) || "").trim();
    const cle = String((env && (env.CLE_API || env.CLE_MISTRAL)) || "").trim();

    if (requete.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: enTetesCors() });
    }

    const chemin = new URL(requete.url).pathname.replace(/\/+$/, "") || "/";

    if (requete.method === "GET" && chemin === "/sante") {
      if (!codeAttendu || !cle) {
        return reponseJson(500, { ok: false, erreur: "relais non configuré : variables secrètes manquantes" });
      }
      return reponseJson(200, { ok: true });
    }

    if (requete.method === "POST") {
      /* La page du liseur envoie à l'adresse exacte saisie par Altur :
         on accepte donc l'appel quel que soit le chemin ("/" ou
         "/discussion"), le code personnel reste le seul verrou. */
      if (!codeAttendu || !cle) {
        return reponseJson(500, { erreur: "relais non configuré : variables secrètes manquantes" });
      }
      let corps = "";
      try {
        corps = await requete.text();
      } catch (e) {
        return reponseJson(400, { erreur: "corps illisible" });
      }
      if (corps.length > 65536) {
        return reponseJson(413, { erreur: "requête trop volumineuse" });
      }
      let recu;
      try { recu = JSON.parse(corps || "{}"); }
      catch (e) { return reponseJson(400, { erreur: "JSON illisible" }); }

      const code = requete.headers.get("x-code-personnel") || recu.code;
      const codeAccepte = (await codeValide(code, codeAttendu)) ||
        (codeInvite && await codeValide(code, codeInvite));
      if (!codeAccepte) {
        return reponseJson(401, { erreur: "code personnel invalide" });
      }
      const messages = nettoyerMessages(recu.messages);
      if (!messages) {
        return reponseJson(400, { erreur: "messages absents ou illisibles" });
      }
      try {
        const reponse = await appelerModele(messages, cle);
        return reponseJson(200, { reponse });
      } catch (e) {
        return reponseJson(502, { erreur: "service de langue indisponible" });
      }
    }

    return reponseJson(404, { erreur: "chemin inconnu" });
  }
};
