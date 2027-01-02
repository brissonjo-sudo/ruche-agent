<p align="center">
  <img src="./assets/ruche-agent-logo.png" alt="Ruche Agent" width="420" />
</p>

<p align="center">
  <strong>Assistant desktop multi-agents autonome et local-first</strong><br />
  <a href="./README.md">English</a> · <a href="./README.fr.md">Français</a>
</p>

---

## À propos

**Ruche Agent** est un assistant desktop multi-agents pensé pour l'autonomie et la confidentialité. Utilisé avec un modèle local, **rien ne sort de votre PC** : pas de cloud obligatoire, pas de télémétrie, tout reste stocké chez vous. Il travaille en arrière-plan, crée et modifie des fichiers, navigue sur le web, gère vos e-mails, fait des recherches et plus encore.

**Systèmes** : Windows, Linux et macOS. L'installation, le démarrage, les tests automatiques et le contrôle du bureau sont vérifiés sur Ubuntu et macOS à chaque modification.

Il fonctionne aussi bien avec :
- **Les API cloud connues** : Anthropic (Claude), OpenAI, Google Gemini, Groq, DeepSeek, Mistral, OpenRouter, Together, xAI, Fireworks, Perplexity, Cerebras, Moonshot, MiniMax, GLM, NVIDIA, Qwen, ou tout endpoint compatible OpenAI.
- **Un serveur local** : Ollama, LM Studio, vLLM, etc.
- **Un modèle local embarqué** : fichiers `.gguf` chargés directement dans Node.js via `node-llama-cpp`, sans serveur externe.

> **Ce n'est que le début.** Tout ce que vous voyez ici est simplement le fruit d'un mois de travail sur mon temps libre. Le projet va continuer à grandir, et je suis **ouvert aux collaborations** (correctifs, améliorations, tests, nouveaux agents, idées) dans le cadre de la licence non commerciale.

---

## Optimisation du moteur et boucle de tâches

Le moteur d'orchestration a été pensé pour consommer peu de tokens et rester fiable même sur des modèles compacts (comme Gemma 31B) : si vous branchez un modèle plus puissant, les résultats seront naturellement encore meilleurs.

- **Déclarations d'outils compactes** pour les modèles sans tool-calling natif (~1 090 tokens au lieu de ~6 700 tokens pour le même jeu d'outils).
- **Chargement à la demande** : au lieu d'envoyer plus de 100 outils à chaque message, les groupes d'outils et les serveurs MCP ne sont révélés que lorsqu'ils sont utiles.
- **Filtrage sémantique local (top-K)** avec `Xenova/bge-m3` (ONNX, multilingue FR/EN, 100 % local) pour n'injecter que les outils, skills et souvenirs pertinents.
- **Condensation automatique du contexte** pour garder des sessions longues fluides sans saturer la fenêtre de contexte.
- **Boucle pilotée par une liste de tâches (to-do list)** : pour les demandes complexes en plusieurs étapes, l'agent crée une check-list en direct via `update_todo_list` (en attente, en cours, terminé), avance étape par étape en vérifiant chaque action avant de cocher la case suivante, et partage cette même liste avec ses sous-agents pour que le suivi reste cohérent jusqu'au bout.

---

## Communiquer en dessinant (une première)

En plus du texte, des fichiers joints et de la dictée vocale, Ruche Agent intègre un **tableau de dessin vectoriel directement dans la fenêtre de chat**.

Vous pouvez dessiner un croquis, entourer un élément, tracer une interface ou schématiser une idée à la main avec :
- Crayon, gomme, ligne, rectangle, ellipse et flèche
- Palette de couleurs, réglage de l'épaisseur, zoom et déplacement sur la feuille
- Export vectoriel SVG et ajout direct au message comme image jointe

C'est une première pour un assistant agentique de bureau : il suffit de gribouiller ce que vous avez en tête quand les mots ne suffisent pas.

---

## Les 16 agents spécialisés

La plupart des agents travaillent en **arrière-plan** dans leur propre boucle isolée et renvoient uniquement le résultat final à la conversation principale.

### Comment l'agent principal choisit et parle aux autres agents

Chaque agent spécialisé a son propre rôle clairement défini. L'agent principal choisit simplement celui qui correspond à votre demande (ou enchaîne plusieurs agents dans l'ordre si la tâche touche plusieurs domaines).

Pour lui déléguer le travail, il lui envoie la consigne, la liste de tâches en cours et les chemins exacts des fichiers déjà créés ou trouvés. Le sous-agent travaille de son côté dans un contexte séparé, puis renvoie uniquement le résultat final à la conversation principale.

Il y a 16 agents aujourd'hui, mais le système permet d'en ajouter beaucoup d'autres sans faire baisser la performance : chaque nouvel agent garde ses propres outils isolés et n'alourdit donc pas le travail de l'agent principal.

### Agents testés en usage réel

| Agent | Outil d'appel | Ce qu'il fait |
| --- | --- | --- |
| **Office** | `call_office_agent` | Lire, créer, modifier et formater des fichiers Excel (formules, graphiques, mise en forme conditionnelle, feuilles), Word (`.docx`), PowerPoint (`.pptx`) et PDF. *(Intensivement testé sur Excel, PDF et lecture de documents.)* |
| **Ruche Code** | `call_ruche_code_agent` | Lecture, création et édition ciblée de code, recherche (`glob`, `grep`), exécution de commandes locales ou dans une sandbox Docker jetable en lecture seule. |
| **Desktop** | `call_desktop_agent` | Contrôle des applications du PC (Windows, Linux, macOS) : ouvrir/fermer des applications, lister et inspecter les fenêtres, cliquer, saisir du texte, envoyer des raccourcis clavier, prendre des captures d'écran. |
| **Emailing & Agenda** | `call_emailing_agent` | Lire et envoyer des e-mails via Gmail et Outlook (OAuth2), créer des événements de calendrier, générer des fichiers `.ics` et trouver des créneaux libres communs. |
| **Visuels** | `call_visuals_agent` | Génération locale de graphiques PNG (`create_chart`) et d'infographies à icônes (`create_infographic`), sans API d'image payante. |

Les outils de base (`list_directory`, `read_file`, `write_file`, `execute_command`, `open_application`, `take_screenshot`, `web_search`, `search_images`, `update_todo_list`, `ask_clarifying_question`, et le chargement dynamique de serveurs MCP comme Excel et Filesystem) ont aussi été testés en conditions réelles.

### Agents implémentés mais pas encore testés en profondeur

Ces 11 agents sont intégrés dans le code mais n'ont pas encore été testés à fond en usage réel :

| Agent | Outil d'appel | Ce qu'il fait |
| --- | --- | --- |
| **Web (Navigateur)** | `call_web_agent` | Navigation automatisée dans un vrai navigateur Chromium (Playwright) en arrière-plan : clics, formulaires, onglets, scroll, exécution JS, captures d'écran, export PDF. |
| **Scraping** | `call_scraping_agent` | Extraction web **en mode invisible** (navigateur headless, aucune fenêtre ouverte à l'écran) : page unique, lot d'URLs, extraction structurée, crawl profond, capture et export PDF. |
| **Deep Research** | `call_deep_research_agent` | Recherche web approfondie multi-sources avec lecture complète des pages et synthèse. |
| **Base de données** | `call_database_agent` | Connexions SQL réelles sur SQLite, PostgreSQL, MySQL et SQL Server (multi-connexions simultanées et exploration de schéma). |
| **Analyse de fichiers** | `call_file_analysis_agent` | Statistiques, agrégations et filtres sur CSV, Excel, JSON, SQLite, XML, HTML, SAS et Stata. |
| **Organisation de fichiers** | `call_file_organizer_agent` | Analyse et tri automatique de dossiers locaux. |
| **Base de connaissances (RAG)** | `call_knowledge_base_agent` | Indexation et recherche sémantique locale dans vos dossiers et documents. |
| **Sécurité** | `call_security_agent` | Audit local du code, détection de secrets et scan des dépendances vulnérables. |
| **SEO** | `call_seo_agent` | Audit SEO on-page, vérifications techniques, visibilité IA et comparaison de pages. |
| **Pricing** | `call_pricing_agent` | Recherche de produits, comparaison de prix unitaire ou en lot, bons plans et suivi d'historique. |
| **Social / Messagerie** | `call_social_agent` | Connexion, lecture et envoi de messages sur Telegram et Discord. |

---

## Installation : légère vs complète

**Prérequis** : Node.js 22+ (recommandé : 24+) et Git.  
L'installation complète avec l'IA locale embarquée, les embeddings, la dictée vocale Whisper et Chromium occupe **environ 2 Go** sur le disque, et la version légère **moins de 1 Go**. Comptez environ 500 Mo de plus avec une carte NVIDIA, et la taille du modèle de chat `.gguf` si vous en ajoutez un. Après chaque `npm install`, les fichiers destinés à d'autres systèmes ou à une carte graphique absente sont retirés automatiquement. Deux scripts et commandes sont fournis selon votre besoin.

### Option 1 : Installation légère (recommandée avec une API ou Ollama / LM Studio)

N'installe pas les runtimes IA embarqués lourds (`node-llama-cpp`, `@huggingface/transformers`). L'application démarre rapidement et bascule proprement en mode dégradé sans erreur pour la recherche sémantique locale.

- **Windows (double-clic)** : `install-light.bat`
- **PowerShell** :
  ```powershell
  cd backend-node; npm run install:light; cd ..\frontend-svelte; npm install; cd ..
  ```
- **Bash (macOS / Linux)** :
  ```bash
  (cd backend-node && npm run install:light) && (cd frontend-svelte && npm install)
  ```

### Option 2 : Installation globale / complète (~2 Go)

Installe l'ensemble des dépendances, y compris le moteur GGUF embarqué (`node-llama-cpp`), les embeddings locaux et la dictée vocale Whisper (`@huggingface/transformers`) et Chromium pour Playwright.

- **Windows (double-clic)** : `install-full.bat`
- **PowerShell** :
  ```powershell
  cd backend-node; npm install --include=optional; npx playwright install --only-shell chromium; cd ..\frontend-svelte; npm install; cd ..
  ```
- **Bash (macOS / Linux)** :
  ```bash
  (cd backend-node && npm install --include=optional && npx playwright install --only-shell chromium) && (cd frontend-svelte && npm install)
  ```

Pour le mode 100 % local :
- **Embeddings locaux** (`Xenova/bge-m3`, ~560 Mo) : téléchargés automatiquement dans `backend-node/embedding/` au premier démarrage en mode complet.
- **Modèles LLM `.gguf`** : non inclus dans le dépôt. Déposez vos fichiers `.gguf` dans `backend-node/models/` puis choisissez le provider `local` dans l'interface, ou utilisez **Ollama**.
- **Outils optionnels de sécurité** (pour `call_security_agent`) : `gitleaks`, `osv-scanner`, `bandit` et `uv` / `uvx` peuvent être ajoutés sur votre `PATH` ou dans `backend-node/vendor/`.

### Paquets Python (installation légère et complète)

Certains agents exécutent des scripts Python. Il leur faut Python 3 dans votre `PATH` (`python` sous Windows, `python3` ailleurs) et les paquets ci-dessous. Les scripts d'installation ne les ajoutent pas : installez seulement ceux dont vous avez besoin.

| Pour | Commande |
|---|---|
| Office (Word, Excel, PowerPoint) | `pip install openpyxl python-docx docxtpl docxcompose python-pptx formulas reportlab PyPDF2` |
| Analyse de fichiers | `pip install pandas lxml openpyxl xlrd pyxlsb odfpy` |
| Scraping, SEO, prix, recherche approfondie | `pip install crawl4ai beautifulsoup4`, puis `crawl4ai-setup` (installe son navigateur) |
| OCR des PDF scannés | `pip install pymupdf` |
| Réseaux sociaux (Telegram) | `pip install telethon` |
| Contrôle du bureau, Windows | `pip install pywinauto` |
| Contrôle du bureau, macOS | `pip install pyobjc-framework-Cocoa pyobjc-framework-Quartz pyobjc-framework-ApplicationServices` |
| Contrôle du bureau, Linux (Debian/Ubuntu) | `sudo apt install python3-gi gir1.2-atspi-2.0 xdotool scrot` |

Sous Linux et macOS, installez-les dans `backend-node/.venv`, que l'application utilise d'elle-même s'il existe :

```bash
python3 -m venv backend-node/.venv
backend-node/.venv/bin/pip install openpyxl python-docx docxtpl docxcompose python-pptx formulas reportlab PyPDF2
```

Pour le contrôle du bureau :

- **macOS** demande votre accord la première fois. Activez l'application qui a lancé Ruche Agent (Terminal, par exemple) dans Réglages Système > Confidentialité et sécurité > Accessibilité, et dans Enregistrement de l'écran pour les captures, puis relancez-la.
- **Linux** : tout fonctionne dans une session X11 (Xorg). Une session Wayland interdit l'envoi de touches et de clics de souris : l'agent peut y lire les fenêtres et utiliser les boutons et champs que les applications exposent, mais pas envoyer de raccourcis clavier.

---

## Démarrage et guide d'utilisation détaillé

### 1. Lancer l'application

Deux façons de démarrer Ruche Agent, plus un mode développement :

**Option A - Lancement en un clic (Windows)**

Double-cliquez sur **`Démarrer Ruche Agent.bat`**. Le script crée automatiquement les fichiers `.env` s'ils manquent, démarre l'application, attend qu'elle soit prête, puis ouvre le navigateur sur `http://localhost:3010`. *(Le premier démarrage, et le premier après une mise à jour, peuvent prendre quelques minutes : l'interface est alors compilée.)*

**Option B - Ligne de commande (Windows, macOS, Linux)**

Sous Linux et macOS, `./start-ruche-agent.sh` installe ce qui manque (installation légère), démarre l'application et ouvre votre navigateur. Ou, sur tous les systèmes :

```bash
cd backend-node
npm run app
```

Ouvrez ensuite **`http://localhost:3010`** dans votre navigateur.

**Pour développer (deux terminaux)**

Pour voir vos modifications au fur et à mesure, lancez le backend et l'interface séparément :

```bash
# Terminal 1 - Backend (http://localhost:3010)
cd backend-node
npm run dev
```

```bash
# Terminal 2 - Frontend (http://localhost:3011)
cd frontend-svelte
npm run dev
```

Ouvrez ensuite **`http://localhost:3011`** dans votre navigateur. *(Le tout premier démarrage du backend peut prendre 1 à 2 minutes le temps de compiler le TypeScript.)*

### 2. Configurer votre modèle IA (Paramètres > LLM)

1. Ouvrez l'icône **Paramètres** dans la barre latérale puis **LLM**.
2. Créez un profil en choisissant un **provider** :
   - **API cloud** : sélectionnez Anthropic, OpenAI, Gemini, Mistral, DeepSeek, Groq, OpenRouter, etc., indiquez le nom du modèle et collez votre clé API. L'URL de base est pré-remplie automatiquement.
   - **Ollama (local)** : sélectionnez `ollama`, gardez `http://localhost:11434` et indiquez le nom de votre modèle local (ex. `ollama list`).
   - **Modèle GGUF embarqué (100 % hors-ligne)** : sélectionnez `local` et entrez le chemin complet vers votre fichier `.gguf` (ex. `C:\...\backend-node\models\mon-modele.gguf`).
3. Le premier profil créé devient automatiquement actif. Vous pouvez créer plusieurs profils et changer de modèle à tout moment depuis la conversation.

### 3. Choisir le mode de conversation et d'orchestration

Dans la barre d'action d'une conversation :
- **Modes** :
  - **Auto** : l'agent choisit librement quand répondre directement ou appeler ses outils et sous-agents.
  - **Plan** : mode réflexion/planification seule, aucun outil n'est exécuté ni aucun fichier modifié.
  - **Modification** : pensé pour les actions concrètes et modifications de fichiers.
- **Orchestration** :
  - **Single** : une boucle d'exécution unique (avec délégation vers les sous-agents).
  - **Team** : deux exécutions indépendantes puis arbitrage pour retenir la meilleure réponse *(attention : consomme deux fois plus d'appels et exécute aussi deux fois les actions ayant des effets de bord)*.

### 4. Interagir avec l'agent

- **Texte & fichiers** : glissez ou joignez des documents et images directement dans le message.
- **Dessin vectoriel** : cliquez sur l'icône de dessin dans la barre de saisie pour ouvrir la feuille de croquis, dessinez (crayon, flèches, formes, gomme, zoom) et ajoutez votre schéma au message.
- **Dictée vocale** : si l'installation complète est faite, le bouton micro transcrit votre voix localement via Whisper.
- **Suivi en direct** : sur les tâches longues, la check-list (`update_todo_list`) s'affiche en cours de route, et l'agent peut vous poser une question interactive s'il a besoin d'une précision avant de continuer.
- **Annulation rapide** : chaque modification de fichier (plain text, Word, Excel, PowerPoint, ZIP) crée un point de sauvegarde automatique. Il suffit de dire « annule » ou « reviens en arrière » (`undo_last_change`) pour restaurer la version précédente.

### 5. Réglages utiles dans l'interface

- **Apparence** : basculez entre le mode **sombre** et **clair** et choisissez une couleur d'accent personnalisée.
- **Langue** : 15 langues disponibles (anglais par défaut). Comme l'apparence, votre choix est enregistré immédiatement sur votre ordinateur et conservé au redémarrage.
- **Mémoire** : consultez, modifiez ou supprimez les faits mémorisés entre les conversations.
- **Skills** : activez/désactivez les skills embarqués ou créez les vôtres.
- **MCP** : activez/désactivez les serveurs du catalogue ou ajoutez vos propres serveurs MCP (stdio ou SSE).
- **Secrets** : stockez des clés API ou variables d'environnement (`$env:MA_CLE`) réutilisables par les outils et serveurs MCP sans jamais les écrire dans le chat. Une commande ne reçoit que les secrets qu'elle cite ou demande explicitement.
- **Vérification / Confirmation** : en mode Auto, les commandes courantes dans le projet (lire, compiler, tester, commit local) se lancent sans demander. Les autres commandes, les envois et les suppressions passent par un vérificateur : un appel séparé au modèle, sans aucun outil, qui compare l'action à ce que vous avez écrit. Il laisse passer ce que vous avez demandé et vous demande en cas de doute. Les actions les plus risquées (droits administrateur, fichiers de démarrage, clés, destinataire que vous n'avez pas écrit, serveur MCP) vous sont toujours demandées. Chaque modèle passe d'abord un court examen : s'il échoue, l'application vous demande à sa place. C'est une IA, elle peut se tromper. Le projet, c'est le dossier de la conversation et les dossiers que vous citez dans vos messages. Après la lecture d'un contenu extérieur (page web, e-mail, message), le nouveau code est vérifié avant d'être lancé, comme les adresses que l'agent compose lui-même et ce qu'il écrit dans une page web. Sur Linux (noyau 6.2 ou plus récent) et macOS, le système limite aussi les commandes : elles ne modifient que le projet et les fichiers temporaires, et ne lisent pas vos clés, sauf accès plus large accepté. Sur Windows 11 à jour (24H2 ou plus récent), c'est le rôle des conteneurs de Microsoft (MXC), que l'application télécharge en arrière-plan au premier démarrage (43 Mo, dont 13 conservés). Ils envoient à Microsoft des données de diagnostic obligatoires : début, fin et erreurs d'exécution ([détails](https://github.com/microsoft/mxc/blob/main/docs/telemetry.md)). Il n'y a rien à installer. Tant que MXC est indisponible (Windows plus ancien, téléchargement ou échec de préparation), aucune commande automatique ne bascule vers une exécution native. Un accès complet non isolé exige une confirmation humaine pour chaque commande, sans choix « toujours autoriser ». Le projet actif est accordé explicitement ; aucun accès en lecture général n'est accordé aux données de l'application, les autres espaces de conversation existants sont explicitement refusés, et leurs dossiers parents ne donnent que les métadonnées. Des droits Windows particuliers restent à vérifier avant un usage sensible. Cela ne constitue pas une isolation réseau générale. Activez le mode confirmation pour valider chaque action. « Isoler les commandes dans Docker » fait tourner les commandes des agents dans un conteneur qui ne voit que le dossier du projet, sans accès à Internet : elles se lancent alors sans demander (désactivé par défaut). L'application n'a pas besoin de Docker : cette option n'apparaît que s'il est installé.

---

## Configurer Gmail et Outlook (OAuth2 et tokens)

Pour lire vos e-mails, envoyer des messages et gérer votre agenda via `call_emailing_agent`, l'application utilise **OAuth2** (vous n'avez **jamais** besoin de donner votre mot de passe de messagerie).

Vous devez d'abord créer des identifiants d'application OAuth2 gratuits et les placer dans **`backend-node/.env`** (copié depuis `backend-node/.env.example`), ou dans **Paramètres > Secrets** :

```env
PORT=3010
DEFAULT_OLLAMA_BASE_URL=http://localhost:11434

GOOGLE_CLIENT_ID=votre_client_id_google
GOOGLE_CLIENT_SECRET=votre_client_secret_google

MICROSOFT_CLIENT_ID=votre_client_id_microsoft
MICROSOFT_CLIENT_SECRET=votre_client_secret_microsoft
```

### Configuration Gmail / Google Calendar

1. Allez sur [Google Cloud Console](https://console.cloud.google.com/) et créez un nouveau projet.
2. Dans **API et services > Bibliothèque**, activez **Gmail API** et **Google Calendar API**.
3. Dans **Écran de consentement OAuth** :
   - Choisissez **Externe**, remplissez les champs obligatoires (nom de l'appli, votre e-mail).
   - En mode **Test**, ajoutez votre propre adresse Gmail dans les **Utilisateurs test**.
4. Dans **Identifiants > Créer des identifiants > ID client OAuth** :
   - Type d'application : **Application Web**.
   - **URI de redirection autorisés** : ajoutez exactement :
     ```text
     http://localhost:3010/api/auth/google/callback
     ```
5. Copiez l'**ID client** et le **Code secret client** dans `GOOGLE_CLIENT_ID` et `GOOGLE_CLIENT_SECRET` (redémarrez le backend après modification de `.env`).

**Autorisations (scopes) demandées automatiquement** :
- `https://mail.google.com/` (lecture/envoi IMAP & SMTP via OAuth2)
- `https://www.googleapis.com/auth/calendar.events` (création d'événements)
- `https://www.googleapis.com/auth/calendar.freebusy` (disponibilités uniquement)
- `https://www.googleapis.com/auth/userinfo.email` (récupération automatique de votre adresse)

### Configuration Outlook / Microsoft 365

1. Allez sur le [portail Microsoft Entra / Azure](https://entra.microsoft.com/) (ou [Azure Portal](https://portal.azure.com/)).
2. Ouvrez **Inscriptions d'applications (App registrations) > Nouvelle inscription**.
   - Nom : par exemple `Ruche Agent`.
   - Types de comptes pris en charge : **Comptes dans un annuaire organisationnel et comptes Microsoft personnels** (multi-tenant + comptes personnels Outlook/Hotmail).
   - **URI de redirection** : plateforme **Web**, URL exacte :
     ```text
     http://localhost:3010/api/auth/microsoft/callback
     ```
3. Sur la page de l'application, copiez l'**ID d'application (client)** dans `MICROSOFT_CLIENT_ID`.
4. Dans **Certificats et secrets > Nouveau secret client**, créez un secret et copiez sa **Valeur** (pas son ID) dans `MICROSOFT_CLIENT_SECRET`.
5. Dans **Autorisations API > Ajouter une autorisation**, ajoutez les autorisations **déléguées** suivantes :
   - `SMTP.Send` (Outlook / Exchange Online : `https://outlook.office.com/SMTP.Send`)
   - `IMAP.AccessAsUser.All` (Outlook / Exchange Online)
   - `Mail.Read` (Microsoft Graph, utilisé pour la lecture des e-mails Outlook)
   - `Calendars.ReadWrite` (Microsoft Graph, pour l'agenda et les créneaux)
   - `offline_access`, `openid`, `profile`, `email`

### Comment les tokens d'envoi et de lecture sont obtenus

Une fois ces identifiants renseignés et le backend lancé :
1. Demandez simplement à l'agent de lire/envoyer un e-mail, ou déclenchez la connexion depuis votre navigateur :
   - Gmail : `http://localhost:3010/api/auth/google/login`
   - Outlook : `http://localhost:3010/api/auth/microsoft/login`
2. Une fenêtre de connexion officielle Google ou Microsoft s'ouvre. Acceptez les autorisations demandées.
3. Le backend récupère automatiquement et enregistre en local dans la table `secrets` de votre base SQLite :
   - **Google** : `GOOGLE_OAUTH_TOKEN`, `GOOGLE_REFRESH_TOKEN`, `GOOGLE_EMAIL_USER`
   - **Microsoft** : `MICROSOFT_OAUTH_TOKEN` (SMTP), `MICROSOFT_REFRESH_TOKEN`, `MICROSOFT_TOKEN_EXPIRES_AT`, `MICROSOFT_GRAPH_ACCESS_TOKEN` (lecture mails & calendrier), `MICROSOFT_GRAPH_TOKEN_EXPIRES_AT`, `MICROSOFT_EMAIL_USER`
4. Les jetons sont **rafraîchis automatiquement** avant d'expirer. En cas de révocation, l'agent vous proposera automatiquement de vous reconnecter.

> **Important** : l'envoi Outlook utilise SMTP OAuth2 (`smtp-mail.outlook.com:587`) et la lecture Outlook passe par **Microsoft Graph** (pour éviter les bugs IMAP connus d'Exchange). Gmail utilise IMAP/SMTP OAuth2 (`imap.gmail.com:993` / `smtp.gmail.com:465`).

---

## Confidentialité et sécurité

- **Stockage 100 % local** : la base SQLite (conversations, réglages, mémoire et secrets) est conservée uniquement sur votre ordinateur dans `~/.ruche-agent/app.db`. Les secrets et clés API y sont chiffrés (AES-256-GCM) ; la clé, `secrets.key`, est protégée par votre session Windows (DPAPI), ou par les permissions du fichier sur macOS/Linux. Une sauvegarde doit contenir les deux fichiers.
- **Mode hors-ligne** : avec Ollama ou un modèle `.gguf` embarqué, aucune requête d'inférence ne quitte votre machine.
- **Protections intégrées** : checkpoints automatiques avant modification (`undo_last_change`), sandbox Docker optionnelle en lecture seule pour tester des commandes à risque, `GET /api/secrets` et `GET /api/settings/profiles` ne renvoient jamais les valeurs des secrets stockés (uniquement les métadonnées), masquage automatique des secrets connus dans les événements émis (`secret-scrub.ts`), transmission minimale des secrets aux serveurs MCP (`buildEnvForServer`), API/WebSocket restreints à la machine locale (`network-guard.ts`), tests de sécurité automatisés (`npm test` dans `backend-node` + CI GitHub Actions), et mode de confirmation globale activable dans les réglages.
- **Protection contre les injections de prompts (`prompt-injection.ts`)** : les contenus externes lus depuis des documents, e-mails, pages web, scraping, messageries, recherches ou serveurs MCP sont nettoyés (suppression des caractères invisibles, bidi, tags Unicode et fausses balises de rôle) puis isolés dans des blocs `<UNTRUSTED_DATA>` avant d'être transmis au modèle. Une détection heuristique (français et anglais) repère les motifs suspects et impose automatiquement une validation humaine avant toute action sensible (commandes shell, écriture de fichiers, envoi d'e-mails/messages, contrôle du bureau, requêtes SQL, appels MCP, gestion des secrets), même si le mode de confirmation globale est désactivé. *(Défense en profondeur : la détection heuristique réduit fortement le risque mais ne garantit pas de bloquer toute formulation inédite.)*

---

## Architecture du dépôt

```text
├── assets/                   # Logo Ruche Agent en couleur (README)
├── backend-node/             # Backend Node.js / TypeScript / Express / SQLite
│   ├── agent/                # Moteur d'orchestration, condensation, MCP, LLM local, embeddings
│   │   └── subagents/        # Les 16 sous-agents spécialisés
│   ├── auth/                 # Flux OAuth2 (Google / Microsoft)
│   ├── conversations/        # Gestionnaire de conversations & WebSocket
│   ├── mcp/                  # Catalogue & client MCP
│   ├── memory/               # Mémoire persistante locale
│   ├── secrets/              # Coffre-fort de secrets local
│   ├── settings/             # Paramètres persistants (thème, langue, profils LLM)
│   ├── skills/               # Routes des skills utilisateur
│   └── voice/                # Dictée vocale locale (Whisper optionnel)
├── frontend-svelte/          # Interface Svelte 5 + Tailwind CSS + i18n (15 langues)
├── skills/                   # Skills embarqués (connaissances & bonnes pratiques)
├── install-light.bat         # Installation légère (API / Ollama)
├── install-full.bat          # Installation complète (~2 Go, IA locale + Playwright)
└── Démarrer Ruche Agent.bat  # Lanceur Windows
```

---

## Crédits et remerciements

Ce projet repose sur de nombreux outils open source, modèles et inspirations :

- **Inspirations et bases** : [OpenHands](https://github.com/All-Hands-AI/OpenHands) (base de l'interface, skills et fichiers de traduction), [Hermes Agent](https://github.com/NousResearch/Hermes-Agent) (inspiration pour la compression de contexte et la mémoire persistante).
- **Frontend** : [Svelte 5](https://svelte.dev/), [SvelteKit](https://kit.svelte.dev/), [Tailwind CSS](https://tailwindcss.com/), [Vite](https://vitejs.dev/), `svelte-i18n`, `marked`, `DOMPurify`, [Mermaid](https://mermaid.js.org/).
- **Backend et données** : [Node.js](https://nodejs.org/), [TypeScript](https://www.typescriptlang.org/), [Express](https://expressjs.com/), `better-sqlite3`, `ws`, `axios`, `knex`, `pg`, `mysql2`, `mssql`, `dotenv`, `multer`, `open`.
- **IA locale et modèles** : [`node-llama-cpp`](https://github.com/withcatai/node-llama-cpp), [Transformers.js](https://huggingface.co/docs/transformers.js) (`@huggingface/transformers`), `BAAI/bge-m3`, Whisper, Gemma (Google), [Ollama](https://ollama.com/).
- **Protocole d'outils** : [Model Context Protocol SDK](https://modelcontextprotocol.io/) (`@modelcontextprotocol/sdk`) et `uv` / `uvx` d'Astral.
- **Bureautique, documents, OCR et visuels** : `exceljs`, `pdf-parse`, `officeparser`, `mammoth`, `adm-zip`, `archiver`, `node-unrar-js`, [Tesseract.js](https://tesseract.projectnaptha.com/), `sharp`, [Lucide](https://lucide.dev/) (`lucide-static`).
- **Web, scraping et automatisation** : [Playwright](https://playwright.dev/), `cheerio`, Crawl4AI.
- **E-mail et OAuth** : `google-auth-library`, `@azure/msal-node`, `nodemailer`, `imapflow`, `mailparser`.
- **Sécurité** : `eslint`, `eslint-plugin-security`, [gitleaks](https://github.com/gitleaks/gitleaks), [osv-scanner](https://github.com/google/osv-scanner), [bandit](https://github.com/PyCQA/bandit).

---

## Licence

Publié sous **PolyForm Noncommercial License 1.0.0** (voir [`LICENSE`](./LICENSE)).

- Autorisé : consulter, utiliser, modifier, forker et partager ce projet librement pour un **usage non commercial** (personnel, apprentissage, recherche, hobby).
- Interdit : tout **usage commercial** sans autorisation écrite préalable.
- Les dépendances tierces, certains skills et fichiers de traduction conservent leurs licences d'origine (MIT, Apache-2.0, etc.).
