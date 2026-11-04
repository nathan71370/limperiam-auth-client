/**
 * Client du service d'identité `limperiam-auth`.
 *
 * Ce paquet ne dépend PAS de Next : il reçoit un jeton, pas une requête. Lire
 * le cookie tient en une ligne côté application (`cookies().get(...)`) ; le
 * faire ici y ferait entrer `next/headers` en dépendance de pair pour masquer
 * un appel trivial, et rendrait le module intestable sans état de requête.
 *
 * Il ne met RIEN en cache. Le jeton de session est opaque et vérifié en base à
 * chaque appel, précisément pour que désactiver un compte le déconnecte
 * immédiatement partout. Un cache, même court, rendrait cette propriété fausse
 * pendant sa durée.
 */

export type SessionPayload = {
  userId: number;
  email: string;
  pseudo: string;
  isAdmin: boolean;
  /**
   * Chemin **relatif** de la photo de profil (`/avatars/7.jpg`), ou `null`.
   *
   * Volontairement pas résolu en URL absolue ici, contrairement à `iconUrl`
   * dans `fetchApps` : `fetchSession` n'a besoin que d'`AUTH_INTERNAL_URL`,
   * et lui imposer `AUTH_PUBLIC_URL` casserait toutes les applications qui
   * ne déclarent aujourd'hui que la première. Passe-le à `avatarUrl()` au
   * moment de l'afficher.
   */
  avatarPath: string | null;
  groups: string[];
  apps: string[];
};

export type GroupRow = { slug: string; name: string };

/**
 * Le service d'identité n'a pas pu répondre. À distinguer absolument de
 * « pas de session » : la première situation doit produire une erreur visible
 * (503), la seconde une redirection vers la connexion. Les confondre enverrait
 * tout le monde vers une page de login servie par un service en panne.
 */
export class AuthUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("Service d'identité injoignable");
    this.name = 'AuthUnavailableError';
    this.cause = cause;
  }
}

export const SESSION_COOKIE = 'lim_session';

const DEFAULT_TIMEOUT_MS = 3000;

function internalUrl(override?: string): string {
  const url = override ?? process.env.AUTH_INTERNAL_URL;
  if (!url) {
    throw new Error(
      "AUTH_INTERNAL_URL n'est pas définie : impossible de vérifier une session.",
    );
  }
  return url.replace(/\/+$/, '');
}

function publicBase(override?: string): string {
  const url = override ?? process.env.AUTH_PUBLIC_URL;
  if (!url) {
    throw new Error(
      "AUTH_PUBLIC_URL n'est pas définie : impossible de construire l'URL de connexion.",
    );
  }
  return url.replace(/\/+$/, '');
}

/**
 * `base` est résolue par l'APPELANT, avant son `try`. Une variable
 * d'environnement manquante est une erreur de configuration, pas une panne du
 * service : la laisser tomber dans le `catch` qui fabrique
 * `AuthUnavailableError` masquerait « tu as oublié AUTH_INTERNAL_URL » derrière
 * « service injoignable », et enverrait chercher un conteneur en bonne santé.
 */
async function callAuth(
  base: string,
  path: string,
  token: string,
  timeoutMs?: number,
  write?:
    | { method: 'PATCH'; body: unknown }
    | { method: 'PUT'; bytes: Uint8Array; contentType: string }
    | { method: 'DELETE' },
): Promise<Response> {
  const controller = new AbortController();
  // Sans délai d'attente, une panne réseau silencieuse (paquets avalés plutôt
  // que refusés) suspendrait le rendu de la page jusqu'au timeout par défaut
  // de l'agent HTTP, qui se compte en minutes.
  const timer = setTimeout(() => controller.abort(), timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const cookie = { cookie: `${SESSION_COOKIE}=${token}` };
    const headers =
      write?.method === 'PATCH'
        ? { ...cookie, 'content-type': 'application/json' }
        : write?.method === 'PUT'
          ? { ...cookie, 'content-type': write.contentType }
          : cookie;

    return await fetch(`${base}${path}`, {
      method: write?.method ?? 'GET',
      headers,
      body:
        write?.method === 'PATCH'
          ? JSON.stringify(write.body)
          : write?.method === 'PUT'
            // Enveloppé dans un Blob : `BodyInit` n'accepte pas un
            // `Uint8Array<ArrayBufferLike>`, que rend tout buffer dont
            // l'origine exacte est inconnue du typeur.
            ? new Blob([write.bytes as BlobPart])
            : undefined,
      signal: controller.signal,
      cache: 'no-store',
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Vérifie un jeton auprès du service d'identité.
 *
 * - `null` renvoyé = pas de session valide (jeton absent, périmé, révoqué).
 * - `AuthUnavailableError` levée = on ne sait pas. L'appelant échoue fermé.
 */
export async function fetchSession(
  token: string | null | undefined,
  opts?: { authUrl?: string; timeoutMs?: number },
): Promise<SessionPayload | null> {
  // Pas de jeton = pas de session, sans aller déranger le service : une page
  // publique visitée par un inconnu ne doit pas produire d'appel réseau.
  if (!token) return null;

  // Hors du try : voir le commentaire de `callAuth`.
  const base = internalUrl(opts?.authUrl);

  let res: Response;
  try {
    res = await callAuth(base, '/api/session', token, opts?.timeoutMs);
  } catch (err) {
    throw new AuthUnavailableError(err);
  }

  if (res.status === 401) return null;
  if (!res.ok) throw new AuthUnavailableError(new Error(`HTTP ${res.status}`));

  try {
    return (await res.json()) as SessionPayload;
  } catch (err) {
    throw new AuthUnavailableError(err);
  }
}

/**
 * Liste des groupes. Renvoie un tableau vide plutôt que de lever, que ce
 * soit parce que la session est refusée ou parce que `callAuth` échoue (panne
 * réseau, service muet) : cette liste ne sert qu'à peupler une UI, son
 * absence ne doit jamais empêcher une page de s'afficher. Contrairement à
 * `fetchSession`, on ne distingue pas ici « pas de session » de « service
 * injoignable » — ce n'est pas dangereux, car une liste de groupes vide ne
 * fait que vider des cases à cocher : elle n'accorde et ne retire aucun
 * accès. C'est `fetchSession` qui garde cette distinction stricte, parce que
 * c'est elle qui décide qui entre.
 */
export async function fetchGroups(
  token: string | null | undefined,
  opts?: { authUrl?: string; timeoutMs?: number },
): Promise<GroupRow[]> {
  if (!token) return [];
  // internalUrl() est résolue hors du try, comme dans fetchSession : une
  // variable d'environnement manquante est une erreur de configuration, pas
  // une panne réseau, et ne doit pas se retrouver avalée par le catch
  // ci-dessous.
  const base = internalUrl(opts?.authUrl);
  let res: Response;
  try {
    res = await callAuth(base, '/api/groups', token, opts?.timeoutMs);
  } catch {
    return [];
  }
  if (!res.ok) return [];
  // Le corps est décodé dans un try au même titre que l'appel réseau : une
  // réponse 200 mal formée (page d'erreur HTML d'un proxy, corps tronqué) fait
  // lever `res.json()`, et ce SyntaxError sortirait du contrat annoncé
  // au-dessus. `fetchGroups` est appelée hors de tout try par ses appelants
  // — dans `app/page.tsx` du dashboard, notamment — précisément parce qu'elle
  // promet de ne pas lever : une liste de cases à cocher vide ne doit jamais
  // faire échouer le rendu d'une page.
  try {
    const body = (await res.json()) as { groups?: GroupRow[] };
    return body.groups ?? [];
  } catch {
    return [];
  }
}

export type Member = {
  userId: number;
  pseudo: string;
  /** Relatif, comme celui de `SessionPayload` : à passer à `avatarUrl()`. */
  avatarPath: string | null;
};

/**
 * Membres d'une application (sans email), pour les applications dont les
 * joueurs sont les membres eux-mêmes.
 *
 * - `[]` sans jeton, ou si la session est refusée (401) ou n'a pas accès à
 *   l'application (403) : il n'y a rien à montrer à cette personne.
 * - `AuthUnavailableError` levée si le service ne répond pas ou répond mal :
 *   contrairement à `fetchGroups`, une liste vide ici n'est pas anodine
 *   (elle ferait disparaître tous les joueurs), l'appelant doit pouvoir se
 *   rabattre sur sa propre copie.
 */
export async function fetchMembers(
  token: string | null | undefined,
  app: string,
  opts?: { authUrl?: string; timeoutMs?: number },
): Promise<Member[]> {
  if (!token) return [];
  // Hors du try : voir le commentaire de `callAuth`.
  const base = internalUrl(opts?.authUrl);

  let res: Response;
  try {
    res = await callAuth(base, `/api/members?app=${encodeURIComponent(app)}`, token, opts?.timeoutMs);
  } catch (err) {
    throw new AuthUnavailableError(err);
  }

  if (res.status === 401 || res.status === 403) return [];
  if (!res.ok) throw new AuthUnavailableError(new Error(`HTTP ${res.status}`));

  try {
    const body = (await res.json()) as { members?: unknown };
    if (!Array.isArray(body.members)) throw new Error('champ `members` absent');
    return body.members as Member[];
  } catch (err) {
    throw new AuthUnavailableError(err);
  }
}

export type DirectoryEntry = Member & { email: string };

/**
 * Annuaire des comptes actifs, **avec leurs adresses** : réservé aux admins.
 * Sert à rapprocher les comptes qu'une application avait avant le SSO, qu'on
 * ne peut reconnaître que par leur adresse. Sans `app`, tous les comptes
 * actifs — y compris les admins, qui accèdent à tout sans être dans un groupe.
 *
 * - `null` sans jeton, ou si la session n'est pas (ou plus) admin : à
 *   distinguer d'un annuaire vide.
 * - `AuthUnavailableError` levée si le service ne répond pas ou répond mal.
 */
export async function fetchDirectory(
  token: string | null | undefined,
  opts?: { app?: string; authUrl?: string; timeoutMs?: number },
): Promise<DirectoryEntry[] | null> {
  if (!token) return null;
  // Hors du try : voir le commentaire de `callAuth`.
  const base = internalUrl(opts?.authUrl);
  const query = opts?.app ? `?app=${encodeURIComponent(opts.app)}` : '';

  let res: Response;
  try {
    res = await callAuth(base, `/api/admin/users${query}`, token, opts?.timeoutMs);
  } catch (err) {
    throw new AuthUnavailableError(err);
  }

  if (res.status === 401 || res.status === 403) return null;
  if (!res.ok) throw new AuthUnavailableError(new Error(`HTTP ${res.status}`));

  try {
    const body = (await res.json()) as { users?: unknown };
    if (!Array.isArray(body.users)) throw new Error('champ `users` absent');
    return body.users as DirectoryEntry[];
  } catch (err) {
    throw new AuthUnavailableError(err);
  }
}

export type AppRow = {
  slug: string;
  name: string;
  url: string;
  /** URL absolue, résolue depuis `AUTH_PUBLIC_URL`. `null` si l'app n'a pas d'icône. */
  iconUrl: string | null;
  categorySlug: string | null;
  categoryName: string | null;
  position: number;
  uptimeMonitor: string | null;
};

/**
 * Le catalogue filtré par les droits de la personne.
 *
 * Contrairement à `fetchGroups`, une panne du service **lève** au lieu de
 * renvoyer un tableau vide : une liste de groupes vide ne fait que vider des
 * cases à cocher, alors qu'une liste d'applications vide afficherait un
 * dashboard désert, exactement comme si la personne n'avait droit à rien.
 * Mieux vaut une page d'erreur explicite qu'un mensonge silencieux. Un 401
 * reste un tableau vide : là, l'absence de session est une réponse, pas une
 * panne, et l'appelant redirigera vers la connexion.
 *
 * C'est ici qu'`iconPath`, relatif tel que le service le stocke, devient une
 * URL absolue : le service n'a pas à connaître sa propre adresse publique,
 * c'est le consommateur qui sait par où il le joint.
 */
export async function fetchApps(
  token: string | null | undefined,
  opts?: { authUrl?: string; publicUrl?: string; timeoutMs?: number },
): Promise<AppRow[]> {
  if (!token) return [];

  // Hors du try : voir le commentaire de `callAuth`. Les deux variables sont
  // résolues avant le moindre appel réseau, pour qu'une configuration
  // incomplète se dise comme telle plutôt qu'en « service injoignable ».
  const base = internalUrl(opts?.authUrl);
  const publicOrigin = publicBase(opts?.publicUrl);

  let res: Response;
  try {
    res = await callAuth(base, '/api/apps', token, opts?.timeoutMs);
  } catch (err) {
    throw new AuthUnavailableError(err);
  }

  if (res.status === 401) return [];
  if (!res.ok) throw new AuthUnavailableError(new Error(`HTTP ${res.status}`));

  let body: { apps?: (Omit<AppRow, 'iconUrl'> & { iconPath: string | null })[] };
  try {
    body = (await res.json()) as typeof body;
  } catch (err) {
    throw new AuthUnavailableError(err);
  }

  return (body.apps ?? []).map(({ iconPath, ...app }) => ({
    ...app,
    iconUrl: iconPath ? `${publicOrigin}${iconPath}` : null,
  }));
}

export type PseudoUpdate = { ok: true; pseudo: string } | { ok: false; error: string };

/**
 * Change le pseudo de la personne à qui appartient le jeton — la sienne
 * seulement, le service tire l'identité de la session.
 *
 * À appeler depuis le SERVEUR d'une application : la requête part sans
 * en-tête `Origin`, ce que la route accepte précisément pour ce cas (voir
 * `assertNoForeignOrigin` côté service).
 *
 * Deux familles de réponses, à ne pas confondre :
 * - `{ ok: false, error }` : un refus à montrer tel quel — pseudo invalide ou
 *   déjà pris (le message vient du service, en français), ou
 *   `NOT_AUTHENTICATED` si la session n'est plus valide ;
 * - `AuthUnavailableError` levée : le service n'a pas répondu correctement,
 *   on ne sait pas si le changement a eu lieu.
 */
export async function updatePseudo(
  token: string | null | undefined,
  pseudo: string,
  opts?: { authUrl?: string; timeoutMs?: number },
): Promise<PseudoUpdate> {
  if (!token) return { ok: false, error: 'NOT_AUTHENTICATED' };

  // Hors du try : voir le commentaire de `callAuth`.
  const base = internalUrl(opts?.authUrl);

  let res: Response;
  try {
    res = await callAuth(base, '/api/me/pseudo', token, opts?.timeoutMs, {
      method: 'PATCH',
      body: { pseudo },
    });
  } catch (err) {
    throw new AuthUnavailableError(err);
  }

  if (res.status === 401) return { ok: false, error: 'NOT_AUTHENTICATED' };
  if (res.status !== 200 && res.status !== 422) {
    throw new AuthUnavailableError(new Error(`HTTP ${res.status}`));
  }

  let body: { pseudo?: unknown; error?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch (err) {
    throw new AuthUnavailableError(err);
  }

  if (res.status === 422) {
    return { ok: false, error: typeof body.error === 'string' ? body.error : 'Pseudo refusé.' };
  }
  if (typeof body.pseudo !== 'string') {
    throw new AuthUnavailableError(new Error('Réponse sans pseudo'));
  }
  return { ok: true, pseudo: body.pseudo };
}

/**
 * Résout un chemin d'avatar en URL absolue vers le service.
 *
 * Séparée de `fetchSession` pour que celle-ci reste utilisable avec la seule
 * `AUTH_INTERNAL_URL` : seules les applications qui affichent des photos ont
 * besoin de connaître l'adresse publique du service.
 *
 * L'image est servie par une route qui exige une session ; le cookie
 * `lim_session` part tout seul depuis une balise `<img>`, le domaine étant
 * commun à toutes les applications.
 */
export function avatarUrl(
  avatarPath: string | null | undefined,
  publicUrl?: string,
): string | null {
  if (!avatarPath) return null;
  return `${publicBase(publicUrl)}${avatarPath}`;
}

export type AvatarUpdate =
  | { ok: true; avatarPath: string | null }
  | { ok: false; error: string };

/**
 * Remplace la photo de la personne à qui appartient le jeton — la sienne
 * seulement, le service tire l'identité de la session.
 *
 * `bytes` est l'image déjà recadrée : le service refuse ce qui n'est pas un
 * PNG, un JPEG ou un WebP, et tranche sur le contenu, pas sur le type
 * annoncé. À appeler depuis le **serveur** de l'application, comme
 * `updatePseudo`.
 */
export async function updateAvatar(
  token: string | null | undefined,
  bytes: Uint8Array,
  contentType: string,
  opts?: { authUrl?: string; timeoutMs?: number },
): Promise<AvatarUpdate> {
  if (!token) return { ok: false, error: 'NOT_AUTHENTICATED' };

  // Hors du try : voir le commentaire de `callAuth`.
  const base = internalUrl(opts?.authUrl);

  let res: Response;
  try {
    res = await callAuth(base, '/api/me/avatar', token, opts?.timeoutMs, {
      method: 'PUT',
      bytes,
      contentType,
    });
  } catch (err) {
    throw new AuthUnavailableError(err);
  }

  return readAvatarResponse(res);
}

/** Retire sa photo et revient aux initiales. */
export async function removeAvatar(
  token: string | null | undefined,
  opts?: { authUrl?: string; timeoutMs?: number },
): Promise<AvatarUpdate> {
  if (!token) return { ok: false, error: 'NOT_AUTHENTICATED' };

  const base = internalUrl(opts?.authUrl);

  let res: Response;
  try {
    res = await callAuth(base, '/api/me/avatar', token, opts?.timeoutMs, { method: 'DELETE' });
  } catch (err) {
    throw new AuthUnavailableError(err);
  }

  return readAvatarResponse(res);
}

async function readAvatarResponse(res: Response): Promise<AvatarUpdate> {
  if (res.status === 401) return { ok: false, error: 'NOT_AUTHENTICATED' };
  // 413 et 422 sont des refus à afficher ; tout le reste est une panne.
  if (res.status !== 200 && res.status !== 413 && res.status !== 422) {
    throw new AuthUnavailableError(new Error(`HTTP ${res.status}`));
  }

  let body: { avatarPath?: unknown; error?: unknown };
  try {
    body = (await res.json()) as typeof body;
  } catch (err) {
    throw new AuthUnavailableError(err);
  }

  if (res.status !== 200) {
    return { ok: false, error: typeof body.error === 'string' ? body.error : 'Photo refusée.' };
  }
  return { ok: true, avatarPath: typeof body.avatarPath === 'string' ? body.avatarPath : null };
}

/** URL de la page de connexion, avec la destination de retour. */
export function loginUrl(next: string, publicUrl?: string): string {
  return `${publicBase(publicUrl)}/login?next=${encodeURIComponent(next)}`;
}

/**
 * Cible du formulaire de déconnexion. À utiliser en **POST** : la route refuse
 * volontairement le GET, pour qu'une balise `<img>` sur un site tiers ne
 * déconnecte pas de toutes les applications du domaine.
 */
export function logoutUrl(publicUrl?: string): string {
  return `${publicBase(publicUrl)}/logout`;
}
