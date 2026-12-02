# copilot-gateway — GitHub Copilot comme fournisseur LLM pour Langfuse

Petite passerelle qui expose **un abonnement GitHub Copilot** sous forme d'API
OpenAI-compatible (`/v1/chat/completions`, `/v1/models`) pour que **Langfuse
self-hosted** puisse l'utiliser dans le **Playground**, les **évaluateurs
LLM-as-a-judge** et les **prompt experiments**, sans clé d'API d'un autre fournisseur.

- Basée sur le **SDK Copilot officiel** (`@microsoft/copilot-sdk` 2.0.5).
- Authentification par **fine-grained PAT personnel** avec la permission de compte
  **Copilot Requests** → **aucune GitHub App** à créer ni à faire autoriser.
- Côté Langfuse : **aucune modification de code**. On crée une connexion LLM de type
  `openai` avec une URL de base personnalisée.

```
Langfuse web + worker ──HTTP, clé interne──▶ copilot-gateway ──SDK Copilot, PAT──▶ GitHub Copilot
     (OpenShift)          Service ClusterIP      (OpenShift)                api.github.com / *.githubcopilot.com
```

## Pourquoi ça fonctionne avec Langfuse

Vérifié dans le code de Langfuse (branche `main`, décembre 2026) :

- Une connexion `openai` avec une **API Base URL personnalisée** est servie par
  `@ai-sdk/openai-compatible` (Vercel AI SDK) en mode **Chat Completions**
  (`packages/shared/src/server/llm/ai-sdk/providers/openai.ts`).
- Les évaluateurs et le test de connexion demandent une sortie structurée via
  `response_format: { type: "json_schema", strict: true }`, que la passerelle transmet au
  SDK Copilot (`responseSchema`).
- Les URL `http://` vers des hôtes privés sont acceptées en self-hosted si l'hôte est
  dans `LANGFUSE_LLM_CONNECTION_WHITELISTED_HOST`.

Le test de bout en bout (`npm test`) utilise **exactement cette pile client**
(`ai` + `@ai-sdk/openai-compatible`) contre la passerelle et le vrai runtime Copilot.

## 1. Valider en 10 minutes sur ton poste (avant OpenShift)

Prérequis : Node.js 22+.

1. Crée le jeton : <https://github.com/settings/personal-access-tokens/new>
   - *Resource owner* : **ton compte personnel** (pas l'organisation)
   - *Repository access* : **Public repositories** (aucun accès dépôt requis)
   - *Permissions → Account* : **Copilot Requests**
2. Lance la passerelle :

   ```bash
   npm ci && npm run build
   export COPILOT_GITHUB_TOKEN='github_pat_...'
   export GATEWAY_API_KEY="$(openssl rand -hex 32)"
   npm start
   ```

   Au démarrage, la ligne `Copilot reachable: N model(s) available: ...` confirme que le
   jeton et la politique Copilot sont bons.

3. Teste :

   ```bash
   curl -s localhost:8080/v1/models -H "Authorization: Bearer $GATEWAY_API_KEY" | jq '.data[] | {id, copilot_premium_multiplier}'
   curl -s localhost:8080/v1/chat/completions -H "Authorization: Bearer $GATEWAY_API_KEY" \
     -H 'content-type: application/json' \
     -d '{"model":"gpt-5-mini","messages":[{"role":"system","content":"Réponds en français."},{"role":"user","content":"Dis bonjour"}]}'
   ```

**Si ça échoue ici, ça échouera aussi sur OpenShift.** Messages fréquents :

| Erreur | Cause probable |
|---|---|
| `Access denied by policy settings` / 403 | La politique **Copilot CLI** est désactivée pour ton siège dans l'organisation/entreprise. Le SDK utilise le même runtime que Copilot CLI : il faut faire activer cette politique (beaucoup plus simple qu'une GitHub App). |
| `401` / `Not authenticated` | PAT expiré, permission *Copilot Requests* manquante, ou PAT *classic* (`ghp_`, non supporté). |
| `Requested model is unavailable` / 400 | Modèle non autorisé par la politique Copilot. Prends un ID retourné par `/v1/models`. |
| `certificate` / `self-signed` | Proxy d'entreprise avec inspection TLS : ajoute la CA interne (voir `Dockerfile`). |

## 2. Déployer sur OpenShift

Dans le **même namespace** que Langfuse.

**a) Construire l'image dans le cluster** (aucun registre externe requis) :

```bash
# Option 1 — le cluster peut joindre github.com
oc new-build https://github.com/boisvertmathieu/copilot-gateway --strategy docker --name copilot-gateway

# Option 2 — build binaire depuis ton poste (envoie seulement les fichiers suivis par git)
oc new-build --name copilot-gateway --strategy docker --binary
git archive --format=tar.gz -o /tmp/copilot-gateway.tar.gz HEAD
oc start-build copilot-gateway --from-archive /tmp/copilot-gateway.tar.gz --follow
```

`npm ci` (dans le build) doit pouvoir télécharger `@microsoft/copilot-sdk` **et**
`@microsoft/copilot-sdk-linux-x64` (le runtime natif). Si vous passez par un miroir npm
(Nexus/Artifactory), ajoutez un `.npmrc`.

> Alternative : chaque tag `v*` publie `ghcr.io/boisvertmathieu/copilot-gateway` via
> GitHub Actions. Si le cluster peut tirer depuis `ghcr.io`, retire l'annotation
> `image.openshift.io/triggers` du manifeste et mets cette image dans `image:`.

**b) Créer le Secret et déployer** :

```bash
oc create secret generic copilot-gateway \
  --from-literal=COPILOT_GITHUB_TOKEN='github_pat_...' \
  --from-literal=GATEWAY_API_KEY="$(openssl rand -hex 32)"

oc apply -f openshift/copilot-gateway.yaml
oc logs deploy/copilot-gateway   # attendre « Copilot reachable »
```

Le manifeste crée un `Deployment` durci (non-root, système de fichiers en lecture seule,
UID arbitraire), un `Service` ClusterIP et une `NetworkPolicy` qui n'autorise que les pods
Langfuse (ajuste le sélecteur à tes labels : `oc get pods --show-labels`). **Aucune Route** :
la passerelle n'a pas à être exposée hors du cluster.

**Sortie réseau** requise depuis le pod : `api.github.com` et `api.githubcopilot.com`
(selon le plan, aussi `api.business.githubcopilot.com` / `api.enterprise.githubcopilot.com`).
Si un proxy d'entreprise est requis, décommente `HTTPS_PROXY`/`NO_PROXY` dans le manifeste.

## 3. Configurer Langfuse

**a) Whitelister la passerelle** sur les conteneurs **web et worker** (les évaluateurs
tournent dans le worker). Langfuse refuse par défaut les URL LLM qui résolvent vers une IP
privée (anti-SSRF). Voir `openshift/langfuse-env.yaml` :

```yaml
LANGFUSE_LLM_CONNECTION_WHITELISTED_HOST: copilot-gateway.<ns>.svc
```

**b) Créer la connexion** : *Project Settings → LLM Connections → Add new LLM API key*

| Champ | Valeur |
|---|---|
| LLM adapter | `openai` |
| Provider name | `copilot` |
| API Key | la valeur de `GATEWAY_API_KEY` |
| API Base URL | `http://copilot-gateway.<ns>.svc:8080/v1` |
| Use Responses API | **désactivé** (seul Chat Completions est servi) |
| Enable default models | **désactivé** |
| Custom models | les IDs retournés par `/v1/models` (ex. `gpt-5-mini`, `claude-sonnet-…`) |

Langfuse teste la connexion à l'enregistrement (une requête à sortie structurée) : si
elle passe, les évaluateurs fonctionneront.

**c) Évaluateurs** : *Settings → Default evaluation model* → provider `copilot` + un modèle.

## Ce qui fonctionne / limites

| Fonction Langfuse | Statut |
|---|---|
| Playground (texte, avec ou sans streaming) | ✅ streaming simulé : la réponse arrive en un seul bloc |
| Évaluateurs LLM-as-a-judge (sortie structurée `json_schema`) | ✅ couvert par le test de bout en bout |
| Prompt experiments sur datasets | ✅ |
| Images en entrée (base64 `data:`) | ✅ (URL `https://` distantes refusées) |
| `reasoning_effort` (*provider options*) | ✅ transmis au modèle s'il le supporte |
| Appels d'outils (tools) dans le Playground | ❌ refusé avec un message clair (400) |
| Évaluateurs « decision model » | ❌ Langfuse les limite à une liste de modèles OpenAI/Google précis |
| `temperature`, `max_tokens`, `top_p` | ⚠️ ignorés (le SDK n'expose pas ces réglages) |
| Conversations multi-tours | ⚠️ l'historique est envoyé comme transcript dans un seul message |

Comportement vérifié (avec le faux fournisseur de `test/`) : le prompt système envoyé au
modèle est **exactement** celui de Langfuse (mode `replace` du SDK, aucun prompt d'agent
ajouté), aucun outil n'est exposé au modèle, et le runtime préfixe seulement le message
utilisateur d'une balise `<current_datetime>`. Chaque requête crée une session éphémère,
supprimée ensuite ; si Langfuse abandonne la requête (délai, annulation), la session Copilot
est interrompue pour ne pas consommer de quota inutilement.

## Points d'attention

- **Coût/quota** : chaque appel consomme des *premium requests* du siège selon le
  multiplicateur du modèle (champ `copilot_premium_multiplier` de `/v1/models`, `0` = inclus).
  Pour des évals en volume, privilégie les modèles inclus, restreins la liste avec
  `ALLOWED_MODELS` et garde `MAX_CONCURRENCY` bas.
- **Gouvernance des données** : les traces évaluées partent vers Copilot sous les conditions
  du siège associé au PAT. Utilise un siège Copilot Business/Enterprise fourni par ton
  organisation, pas un abonnement personnel, dès qu'il y a des données réelles.
- **Identité** : tout l'usage est attribué au compte du PAT. C'est adapté à un essai ou à
  une équipe restreinte ; pour un service partagé durable, voir avec l'équipe GitHub pour
  un compte de service doté d'un siège Copilot.
- **Rotation** : à l'expiration du PAT, mets à jour le Secret puis
  `oc rollout restart deploy/copilot-gateway`.
- **Sécurité** : la clé `GATEWAY_API_KEY` est la seule barrière devant ton quota Copilot ;
  garde la passerelle interne au cluster (pas de Route) et la `NetworkPolicy` active.

## Variables d'environnement

| Variable | Défaut | Rôle |
|---|---|---|
| `COPILOT_GITHUB_TOKEN` | — (requis) | PAT fine-grained *Copilot Requests* |
| `GATEWAY_API_KEY` | — (requis, ≥ 24 car.) | Clé que Langfuse envoie en `Authorization: Bearer` (ou `x-api-key`) |
| `DEFAULT_MODEL` | `gpt-5-mini` | Modèle si la requête n'en précise pas |
| `ALLOWED_MODELS` | (tous) | Liste d'IDs séparés par des virgules ; filtre aussi `/v1/models` |
| `MAX_CONCURRENCY` | `4` | Sessions Copilot simultanées |
| `MAX_QUEUE` | `100` | Requêtes en attente au-delà desquelles la passerelle répond 429 |
| `REQUEST_TIMEOUT_MS` | `180000` | Délai max par requête (la session est interrompue au-delà) |
| `MAX_BODY_BYTES` | `10485760` | Taille max du corps de requête |
| `DEFAULT_SYSTEM_PROMPT` | `You are a helpful assistant.` | Prompt système si la requête n'en contient aucun |
| `PORT` | `8080` | Port HTTP |

## Développement et tests

```bash
npm ci
npm test
```

`npm test` compile puis lance :

- `test/openai.test.mjs` — tests unitaires de la traduction OpenAI ⇄ SDK ;
- `test/e2e.test.mjs` — bout en bout **sans compte Copilot** : client Langfuse (Vercel AI SDK)
  → passerelle → vrai runtime Copilot → `test/stub-upstream.mjs`, un faux fournisseur
  OpenAI qui enregistre ce que le runtime envoie en amont (prompt système, `response_format`,
  outils). La passerelle s'y branche via `TEST_UPSTREAM_BASE_URL` (réservé aux tests).

## Structure

```
src/server.ts            serveur HTTP, sessions SDK Copilot, concurrence, arrêt propre
src/openai.ts            traduction pure OpenAI Chat Completions ⇄ SDK (testée unitairement)
test/                    tests unitaires, bout en bout et faux fournisseur OpenAI
openshift/               Deployment + Service + NetworkPolicy, variables Langfuse
Dockerfile               image UBI 9 Node.js 22, compatible UID arbitraire OpenShift
```
