# limperiam-auth-client

Client du service d'identité maison `limperiam-auth`. Il vérifie un jeton de
session opaque auprès du service, et n'assume rien d'autre sur son appelant :
il ne dépend pas de Next (il reçoit un jeton, pas une requête) et il ne met
rien en cache (voir plus bas pourquoi).

## Installation

Le paquet n'est pas publié sur npm ; il s'installe directement depuis Git :

```bash
npm install github:nathan71370/limperiam-auth-client
```

npm exécute automatiquement le script `prepare` (qui compile `src/` vers
`dist/`) lors d'une installation depuis Git. **L'image Docker qui exécute
cette installation doit avoir `git` disponible** — sans lui, `npm install`
échoue à résoudre la dépendance avant même d'atteindre `prepare`.

## Surface publique

```ts
type SessionPayload = {
  userId: number;
  email: string;
  pseudo: string;
  isAdmin: boolean;
  /** Chemin relatif (`/avatars/7.jpg`) ou null — à passer à `avatarUrl()`. */
  avatarPath: string | null;
  groups: string[];
  apps: string[];
};

type GroupRow = { slug: string; name: string };

type Member = { userId: number; pseudo: string; avatarPath: string | null };

type AppRow = {
  slug: string;
  name: string;
  url: string;
  /** URL absolue, résolue depuis AUTH_PUBLIC_URL. */
  iconUrl: string | null;
  categorySlug: string | null;
  categoryName: string | null;
  position: number;
  uptimeMonitor: string | null;
};

class AuthUnavailableError extends Error {}

const SESSION_COOKIE = 'lim_session';

function fetchSession(
  token: string | null | undefined,
  opts?: { authUrl?: string; timeoutMs?: number },
): Promise<SessionPayload | null>;

function fetchGroups(
  token: string | null | undefined,
  opts?: { authUrl?: string; timeoutMs?: number },
): Promise<GroupRow[]>;

function fetchMembers(
  token: string | null | undefined,
  app: string,
  opts?: { authUrl?: string; timeoutMs?: number },
): Promise<Member[]>;

function fetchDirectory(
  token: string | null | undefined,
  opts?: { app?: string; authUrl?: string; timeoutMs?: number },
): Promise<DirectoryEntry[] | null>;

function fetchApps(
  token: string | null | undefined,
  opts?: { authUrl?: string; publicUrl?: string; timeoutMs?: number },
): Promise<AppRow[]>;

type PseudoUpdate = { ok: true; pseudo: string } | { ok: false; error: string };

function updatePseudo(
  token: string | null | undefined,
  pseudo: string,
  opts?: { authUrl?: string; timeoutMs?: number },
): Promise<PseudoUpdate>;

function avatarUrl(
  avatarPath: string | null | undefined,
  publicUrl?: string,
): string | null;

type AvatarUpdate = { ok: true; avatarPath: string | null } | { ok: false; error: string };

function updateAvatar(
  token: string | null | undefined,
  bytes: Uint8Array,
  contentType: string,
  opts?: { authUrl?: string; timeoutMs?: number },
): Promise<AvatarUpdate>;

function removeAvatar(
  token: string | null | undefined,
  opts?: { authUrl?: string; timeoutMs?: number },
): Promise<AvatarUpdate>;

function loginUrl(next: string, publicUrl?: string): string;

function logoutUrl(publicUrl?: string): string;
```

- `fetchSession` renvoie `null` quand il n'y a pas de session valide (jeton
  absent, périmé ou révoqué), et lève `AuthUnavailableError` quand le service
  d'identité n'a pas pu répondre. Ces deux cas doivent être traités
  différemment par l'appelant : le premier redirige vers la connexion, le
  second affiche une erreur (503) — les confondre enverrait tout le monde vers
  une page de login servie par un service en panne.
- `fetchGroups` renvoie un tableau vide aussi bien sans jeton que sur une
  session refusée : cette liste ne sert qu'à peupler une UI, son absence ne
  doit jamais empêcher une page de s'afficher.
- `fetchMembers` renvoie les membres de l'application `app` : `[{ userId, pseudo, avatarPath }]`, jamais d'email
  (route `GET /api/members` de limperiam-auth). Renvoie `[]` sans jeton ou sur
  401/403 ; lève `AuthUnavailableError` si le service est injoignable ou répond
  mal — à l'appelant de se rabattre sur sa copie locale.
- `fetchDirectory` renvoie l'annuaire **avec les adresses** (route
  `GET /api/admin/users`), donc seulement pour une session admin : `null`
  sinon, ou sans jeton. Sert à rapprocher par adresse les comptes qu'une
  application avait avant le SSO. Lève `AuthUnavailableError` comme
  `fetchMembers`.
- `fetchApps` renvoie le catalogue **déjà filtré par les droits** de la
  personne — le filtrage est fait par la requête SQL du service, jamais dans
  le navigateur. Elle renvoie un tableau vide sans jeton et sur un 401, mais
  **lève** `AuthUnavailableError` dès que le service ne répond pas
  correctement. Cette différence de contrat avec `fetchGroups` est délibérée :
  une liste de groupes vide ne fait que vider des cases à cocher, alors qu'une
  liste d'applications vide afficherait un dashboard désert, exactement comme
  si la personne n'avait droit à rien. Mieux vaut une page d'erreur explicite
  qu'un mensonge silencieux.

  C'est aussi elle qui résout `iconPath` (relatif, tel que le service le
  stocke) en URL absolue : le service n'a pas à connaître sa propre adresse
  publique, c'est le consommateur qui sait par où il le joint. `fetchApps` est
  donc la seule fonction à avoir besoin des **deux** variables d'URL à la fois.
- `updatePseudo` change le pseudo de la personne à qui appartient le jeton —
  la sienne seulement. À appeler depuis le **serveur** de l'application : la
  requête part sans en-tête `Origin`, ce que le service accepte précisément
  pour ce cas (un navigateur, lui, pose toujours `Origin`, donc ce n'est pas
  une ouverture au CSRF). `{ ok: false, error }` est un refus à afficher tel
  quel — pseudo invalide ou déjà pris, message en français venu du service —
  ou `NOT_AUTHENTICATED` ; `AuthUnavailableError` est levée quand le service
  n'a pas répondu correctement, et qu'on ne sait donc pas si le changement a
  eu lieu.
- `avatarPath` n'est **pas** résolu en URL absolue par `fetchSession`, à la
  différence d'`iconUrl` dans `fetchApps`. La raison est un refus de casser
  l'existant : `fetchSession` ne réclame aujourd'hui qu'`AUTH_INTERNAL_URL`, et
  toutes les applications déjà branchées ne déclarent que celle-là. Exiger
  `AUTH_PUBLIC_URL` pour lire une session les ferait toutes tomber sur une
  erreur de configuration. `avatarUrl()` fait la résolution au moment de
  l'affichage, et n'est donc réclamée que par les applications qui montrent
  des visages.
- `updateAvatar` / `removeAvatar` changent la photo de la personne à qui
  appartient le jeton, la sienne seulement. Mêmes règles qu'`updatePseudo` :
  à appeler depuis le serveur de l'application, `{ ok: false, error }` est un
  refus à afficher tel quel (photo trop lourde, format non reconnu), et
  `AuthUnavailableError` quand on ne sait pas si le changement a eu lieu. Les
  octets sont l'image **déjà recadrée** : le service tranche sur le contenu,
  jamais sur le type annoncé, et n'accepte que PNG, JPEG et WebP.
- `loginUrl` / `logoutUrl` construisent les URL publiques de connexion et de
  déconnexion. `logoutUrl` doit être utilisée en **POST** : la route refuse
  volontairement le GET, pour qu'une balise `<img>` sur un site tiers ne
  déconnecte pas de toutes les applications du domaine.

## Variables d'environnement

| Variable            | Rôle                                                                 |
| -------------------- | --------------------------------------------------------------------- |
| `AUTH_INTERNAL_URL`  | Base URL par laquelle le serveur de l'application appelle `limperiam-auth` (ex. `http://limperiam-auth:3000`, résolution interne au réseau Docker). Requise par `fetchSession`, `fetchGroups`, `fetchApps` et `updatePseudo`. |
| `AUTH_PUBLIC_URL`    | Base URL publique du service, utilisée pour construire les liens de connexion/déconnexion vus par le navigateur (ex. `https://auth.limperiam.com`). Requise par `loginUrl`, `logoutUrl`, `fetchApps` (résolution des URL d'icônes) et `avatarUrl`. |

Chaque fonction accepte aussi `authUrl` / `publicUrl` en option pour
surcharger la variable d'environnement correspondante — utile pour les tests,
inutile en usage normal.

Une variable manquante lève une erreur explicite qui la nomme, plutôt que de
se déguiser en panne du service : c'est une erreur de configuration, pas un
incident réseau.

## Pourquoi aucun cache

Le jeton de session est **opaque** : il ne contient aucune information, il
n'est qu'une clé vérifiée en base à chaque appel via `GET /api/session`.
C'est ce qui permet de désactiver un compte et de le déconnecter
**immédiatement** de toutes les applications du domaine. Mettre en cache la
réponse — même quelques secondes — réintroduirait une fenêtre pendant
laquelle un compte révoqué resterait connecté ailleurs : cela viderait le
jeton opaque de sa seule raison d'être.

## Exemple d'adaptateur Next.js

Le paquet ne lit pas le cookie lui-même (voir plus haut) ; c'est à
l'application de le récupérer et de le transmettre :

```ts
// lib/session.ts
import { cookies } from 'next/headers';
import { fetchSession, SESSION_COOKIE, type SessionPayload } from 'limperiam-auth-client';

export async function getSession(): Promise<SessionPayload | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return fetchSession(token);
}

export async function requireSession(): Promise<SessionPayload> {
  const session = await getSession();
  if (!session) {
    // AuthUnavailableError n'est pas rattrapée ici : elle doit remonter
    // jusqu'à une page d'erreur 503, pas se confondre avec "pas connecté".
    throw new Response(null, { status: 302, headers: { Location: '/login' } });
  }
  return session;
}
```
