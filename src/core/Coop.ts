import * as THREE from 'three/webgpu';
import { clone as skeletonClone } from 'three/addons/utils/SkeletonUtils.js';
import type { ZombieConfig } from '../game/ZombieConfig';

/**
 * Co-op à 2 joueurs dans le MÊME navigateur (phase 8, première version) :
 * deux onglets de http://localhost:5173 communiquent par **BroadcastChannel**
 * (même origine, même profil navigateur — aucun serveur dédié, aucune
 * nouvelle dépendance).
 *
 * Phase 8 suite : un **transport WebSocket** optionnel porte le MÊME
 * protocole vers un serveur dédié (`server/coop.mjs`) pour du jeu
 * **inter-machines**. Il est sélectionné par le paramètre d'URL `server`
 * (ex. `?coop=host&server=ws://localhost:8787` ; valeur vide = constante
 * `DEFAULT_COOP_SERVER_URL`). Sans `server`, BroadcastChannel reste le
 * transport par défaut : solo et co-op local strictement inchangés. En
 * WebSocket, le serveur attribue l'identifiant joueur, relaie les messages
 * entre les pairs du salon et synthétise un `bye` à toute déconnexion ;
 * le modèle reste **hôte-autoritaire** (le serveur ne simule pas les
 * zombies — limite documentée, simulation serveur = prochaine étape).
 *
 * Robustesse (phase 8 robustesse) :
 * - **Reconnexion automatique** côté client, transport WebSocket uniquement :
 *   à la perte de la socket, backoff exponentiel plafonné (0,5 s → 8 s,
 *   nombre d'essais configurable) avec indicateur HUD « reconnexion… ».
 *   Chaque tentative présente `resume=<ancienId>` au serveur, qui ressuscite
 *   le même identifiant si possible (cimetière du salon ou remplacement
 *   propre de la vieille socket) : même salon, même identifiant, pas de
 *   fantôme. BroadcastChannel n'a pas de connexion à perdre : inchangé.
 * - **Réplication visuelle skinnée** : le client clone le MÊME GLB que
 *   l'hôte (SkeletonUtils) et rejoue les états reçus — position/rotation
 *   interpolées en douceur entre les snapshots 10 Hz, clip d'animation
 *   répliqué par son nom (`anim` du snapshot), PV suivi. Les hitbox et
 *   l'IA restent côté hôte ; le client ne fait que du cosmétique.
 *
 * Rôles :
 * - **hôte** (`?coop=host`) : simule les zombies (IA, vagues, dégâts) comme
 *   en solo, et diffuse leurs positions/états 10 fois par seconde.
 * - **client** (`?coop=join`) : ne fait PAS tourner sa propre IA de vagues ;
 *   il affiche les zombies répliqués (modèles skinnés) et délègue ses tirs à
 *   l'hôte, qui reste autoritaire sur les dégâts.
 *
 * Session partagée : le suffixe du channel vient du paramètre d'URL
 * `coopSession` (défaut « default ») — les deux onglets doivent utiliser la
 * même valeur. `coopName` personnalise le nom affiché au-dessus de l'avatar.
 *
 * Sans paramètre `coop`, Game ne crée aucune CoopSession : le solo est
 * strictement inchangé.
 *
 * Protocole (messages structurés clonés, tableaux de nombres pour les
 * vecteurs — un THREE.Vector3 ne survit pas au clone structuré) :
 * - hello / welcome : appariement (renvoyé toutes les 400 ms tant que seul)
 * - state  : position/rotation/santé du joueur local, 10 Hz, dans les deux sens
 * - shot   : tir signalé (traceur cosmétique chez le pair ; dégâts réels
 *            résolus par l'hôte pour les tirs du client)
 * - zombies: snapshot hôte → client (positions, états, PV, clip courant
 *            `anim`, vague), 10 Hz
 * - playerDamage : hôte → client (un zombie de l'hôte a frappé le client)
 * - damaged      : client → hôte (accusé : les dégâts subis remontent à
 *                  l'hôte, qui connaît ainsi la santé du joueur distant)
 * - score        : hôte → client (points d'un kill effectué par le client)
 * - bye          : déconnexion volontaire ; sinon timeout de 3 s sans nouvelle
 *
 * Limites assumées (documentées dans le rapport) :
 * - 2 joueurs maximum (le premier pair rencontré est conservé) ;
 * - réplication des clips par NOM uniquement : la phase dans le clip n'est
 *   pas synchronisée (un clip répliqué redémarre à sa transition) et le
 *   timeScale de locomotion est ESTIMÉ depuis les deltas de snapshots ;
 * - tirs de mêlée (couteau) non répliqués ; drones et pickups restent locaux ;
 * - pas de LOD sur les répliques (modèle complet toujours) ;
 * - si l'hôte meurt la simulation s'arrête.
 */

export type CoopRole = 'host' | 'client';

/** Tir sérialisé pour le réseau (phase 8) — produit par le hook Weapon.onShot. */
export interface ShotInfo {
  origin: THREE.Vector3;
  dir: THREE.Vector3;
  endPoint: THREE.Vector3;
  damage: number;
}

/** Tir reçu du pair (vectors reconstruits côté réception). */
export interface RemoteShot {
  origin: THREE.Vector3;
  dir: THREE.Vector3;
  endPoint: THREE.Vector3;
  damage: number;
  fromName: string;
}

/** État du joueur local envoyé au pair 10 fois par seconde. */
export interface CoopLocalState {
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  health: number;
  alive: boolean;
}

/** Une entrée de snapshot de zombie (identifiant stable côté hôte). */
export interface ZombieSnapshotEntry {
  id: number;
  x: number;
  y: number;
  z: number;
  yaw: number;
  state: string;
  hp: number;
  /** Nom du clip d'animation courant côté hôte (phase 8 robustesse) :
   *  le client rejoue le même clip. Absent chez un hôte plus ancien →
   *  repli sur une correspondance état → clip. */
  anim?: string | null;
}

/** Snapshot complet des zombies de l'hôte. */
export interface ZombieSnapshot {
  wave: number;
  remaining: number;
  list: ZombieSnapshotEntry[];
}

/** Cible distante exposée à ZombieManager (hôte) : structurellement
 *  compatible avec son interface RemoteTarget. */
export interface CoopRemoteTarget {
  position: THREE.Vector3;
  alive: boolean;
}

/** Points d'ancrage du jeu, fournis par Game à la construction. */
export interface CoopCallbacks {
  getLocalState: () => CoopLocalState;
  /** Hôte uniquement : état courant des zombies simulés. */
  getZombieSnapshot: () => ZombieSnapshot;
  /** Tir reçu du pair (les deux rôles ; l'hôte y résout les dégâts). */
  onRemoteShot: (shot: RemoteShot) => void;
  /** Client uniquement : nouveau snapshot de zombies reçu. */
  onSnapshot: (snap: ZombieSnapshot) => void;
  /** Client uniquement : l'hôte signale des dégâts subis par le joueur local. */
  onRemoteDamage: (amount: number) => void;
  /** Client uniquement : points gagnés (kill effectué par le client). */
  onScore: (points: number) => void;
  onPeerJoin: (name: string) => void;
  onPeerLeave: (name: string) => void;
  /** WebSocket uniquement : reconnexion en cours (essai n, délai avant
   *  le prochain essai en ms) — pilote l'indicateur HUD « reconnexion… ». */
  onReconnecting?: (attempt: number, delayMs: number) => void;
  /** WebSocket uniquement : transport rétabli (identifiant attribué). */
  onReconnected?: () => void;
  /** WebSocket uniquement : essais épuisés ou refus définitif du serveur. */
  onReconnectFailed?: (reason: string) => void;
}

/** Visuel du zombie répliqué (phase 8 robustesse) : le MÊME prototype GLB
 *  et les MÊMES clips que l'hôte, plus la config (hauteur, clips, vitesses
 *  de locomotion). Fourni par Game à la construction de la session. */
export interface CoopZombieVisual {
  proto: THREE.Group | null;
  clips: THREE.AnimationClip[];
  config: ZombieConfig;
}

type CoopMessage =
  | { t: 'hello'; from: string; name: string; role: CoopRole }
  | { t: 'welcome'; from: string; name: string; role: CoopRole }
  | { t: 'state'; from: string; name: string; state: CoopLocalState }
  | {
      t: 'shot';
      from: string;
      origin: [number, number, number];
      dir: [number, number, number];
      end: [number, number, number];
      damage: number;
    }
  | { t: 'zombies'; from: string; snap: ZombieSnapshot }
  | { t: 'playerDamage'; from: string; amount: number }
  | { t: 'damaged'; from: string; amount: number; health: number }
  | { t: 'score'; from: string; points: number }
  | { t: 'bye'; from: string; name: string };

/** URL par défaut du serveur co-op WebSocket (phase 8 suite) — surchargeable
 *  par le paramètre d'URL `server` (valeur vide = cette constante). */
export const DEFAULT_COOP_SERVER_URL = 'ws://localhost:8787';

const CHANNEL_PREFIX = 'fps-zombie-coop-';
/** Renvoi du hello tant que le pair n'est pas apparié (ms). */
const HELLO_INTERVAL_MS = 400;
/** Fréquence d'envoi de l'état du joueur (ms). */
const STATE_INTERVAL_MS = 100;
/** Fréquence d'envoi des snapshots de zombies par l'hôte (ms). */
const SNAPSHOT_INTERVAL_MS = 100;
/** Vérification du timeout du pair (ms). */
const TIMEOUT_CHECK_MS = 500;
/** Le pair est déclaré déconnecté après ce silence (ms). */
const PEER_TIMEOUT_MS = 3000;
/** Reconnexion automatique (WebSocket uniquement) : backoff exponentiel
 *  plafonné — 0,5 s, 1 s, 2 s, 4 s, 8 s, 8 s… Nombre d'essais configurable
 *  via les options de construction (défaut ci-dessous). */
const RECONNECT_BASE_DELAY_MS = 500;
const RECONNECT_MAX_DELAY_MS = 8000;
const RECONNECT_DEFAULT_MAX_ATTEMPTS = 10;

// --- Transports (phase 8 suite) ---------------------------------------------

/** Messages de contrôle émis par le serveur WebSocket (hors protocole
 *  entre pairs) : attribution d'identifiant, refus de salon plein et
 *  remplacement de connexion (reprise de session par une autre socket). */
type CoopServerControl =
  | { t: 'assigned'; id: string; session: string }
  | { t: 'rejected'; reason: string }
  | { t: 'replaced' };

/** Transport de messages co-op : BroadcastChannel (défaut) ou WebSocket. */
interface CoopTransport {
  onMessage: ((msg: CoopMessage) => void) | null;
  send(msg: CoopMessage): void;
  close(): void;
}

/** Transport BroadcastChannel (défaut, inchangé) : même navigateur. */
class BroadcastChannelTransport implements CoopTransport {
  onMessage: ((msg: CoopMessage) => void) | null = null;
  private readonly channel: BroadcastChannel;

  constructor(sessionId: string) {
    this.channel = new BroadcastChannel(CHANNEL_PREFIX + sessionId);
    this.channel.onmessage = (ev: MessageEvent<CoopMessage>) => {
      this.onMessage?.(ev.data);
    };
  }

  send(msg: CoopMessage): void {
    this.channel.postMessage(msg);
  }

  close(): void {
    this.channel.close();
  }
}

/**
 * Transport WebSocket (phase 8 suite) : serveur dédié `server/coop.mjs`
 * pour du co-op inter-machines. Le serveur attribue l'identifiant joueur
 * (message `assigned`, qui déclenche le démarrage du protocole), relaie les
 * messages entre les pairs du salon et synthétise un `bye` à toute
 * déconnexion intempestive. Les messages partent en JSON (pas de clone
 * structuré sur WebSocket) — le protocole n'utilise que des types JSON
 * (nombres, chaînes, tableaux, objets plats), donc sérialisable tel quel.
 */
class WebSocketTransport implements CoopTransport {
  onMessage: ((msg: CoopMessage) => void) | null = null;
  private socket: WebSocket | null = null;
  private closed = false;
  /** Messages sérialisés émis avant l'ouverture de la socket. */
  private pending: string[] = [];

  constructor(
    url: string,
    sessionId: string,
    name: string,
    role: CoopRole,
    /** Identifiant réclamé lors d'une reconnexion (reprise de session) ;
     *  null à la première connexion. Le serveur ressuscite le même id si
     *  possible. */
    resumeId: string | null,
    /** Appelé avec l'identifiant attribué par le serveur. */
    onAssigned: (id: string) => void,
    /** Appelé si la socket se ferme sans `close()` volontaire. */
    onClosed: () => void,
    /** Appelé sur refus définitif du serveur (salon plein, connexion
     *  remplacée par une reprise ailleurs) : pas de reconnexion alors. */
    onRefused: (reason: string) => void,
  ) {
    const target = new URL(url);
    target.searchParams.set('session', sessionId);
    target.searchParams.set('name', name);
    target.searchParams.set('role', role);
    if (resumeId) target.searchParams.set('resume', resumeId);
    const socket = new WebSocket(target);
    this.socket = socket;
    socket.onopen = () => {
      for (const data of this.pending) socket.send(data);
      this.pending = [];
    };
    socket.onmessage = (ev: MessageEvent) => {
      let msg: CoopMessage | CoopServerControl;
      try {
        msg = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
      } catch {
        return; // trame non JSON : ignorée
      }
      if (!msg || typeof msg !== 'object' || typeof msg.t !== 'string') return;
      if (msg.t === 'assigned') {
        onAssigned(msg.id);
        return;
      }
      if (msg.t === 'rejected') {
        console.warn('[Coop] Refus du serveur :', msg.reason);
        onRefused(msg.reason);
        return; // la socket va se fermer -> onClosed (sans reconnexion)
      }
      if (msg.t === 'replaced') {
        console.warn('[Coop] Connexion remplacée par une reprise ailleurs');
        onRefused('Connexion remplacée par une reprise de session ailleurs');
        return;
      }
      this.onMessage?.(msg);
    };
    socket.onclose = () => {
      if (!this.closed) onClosed();
    };
    socket.onerror = () => {
      /* « onclose » suit toujours */
    };
  }

  send(msg: CoopMessage): void {
    if (this.closed) return;
    const data = JSON.stringify(msg);
    const socket = this.socket;
    if (socket && socket.readyState === WebSocket.OPEN) socket.send(data);
    else if (socket && socket.readyState === WebSocket.CONNECTING) this.pending.push(data);
  }

  close(): void {
    this.closed = true;
    this.socket?.close();
    this.socket = null;
    this.pending = [];
  }
}

/** Vecteur tampon réutilisé (pas d'allocation par snapshot). */
const TMP_VEC = new THREE.Vector3();

/** Interpolation angulaire par le plus court chemin : évite les snaps de
 *  rotation entre les snapshots réseau (10 Hz). */
function dampAngle(current: number, target: number, lambda: number, dt: number): number {
  const delta = Math.atan2(Math.sin(target - current), Math.cos(target - current));
  return current + delta * (1 - Math.exp(-lambda * dt));
}

/** Étiquette texte au-dessus de l'avatar distant (sprite canvas, sans dépendance). */
function makeLabelSprite(text: string): THREE.Sprite {
  const canvas = document.createElement('canvas');
  canvas.width = 256;
  canvas.height = 64;
  const ctx = canvas.getContext('2d')!;
  ctx.fillStyle = 'rgba(10, 14, 20, 0.75)';
  ctx.fillRect(0, 0, 256, 64);
  ctx.strokeStyle = '#4a90d9';
  ctx.lineWidth = 4;
  ctx.strokeRect(2, 2, 252, 60);
  ctx.fillStyle = '#cfe3ff';
  ctx.font = 'bold 30px system-ui, sans-serif';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(text, 128, 34, 240);
  const texture = new THREE.CanvasTexture(canvas);
  const sprite = new THREE.Sprite(
    new THREE.SpriteMaterial({ map: texture, transparent: true, depthWrite: false }),
  );
  sprite.scale.set(1.8, 0.45, 1);
  return sprite;
}

interface Replica {
  group: THREE.Group;
  /** Hitbox cosmétique invisible (raycast des tirs du client, sans dégâts
   *  locaux) — ou capsule VISIBLE en repli si le modèle skinné manque. */
  mesh: THREE.Mesh;
  /** Clone skinné du GLB de l'hôte (null en repli capsule). */
  model: THREE.Object3D | null;
  mixer: THREE.AnimationMixer | null;
  actions: Record<string, THREE.AnimationAction>;
  /** Clip actuellement joué (nom), null si aucun. */
  current: string | null;
  /** 'skinned' = vrai modèle GLB répliqué ; 'capsule' = repli de secours. */
  kind: 'skinned' | 'capsule';
  /** true si le clone contient un SkinnedMesh (preuve pour les tests). */
  skinned: boolean;
  /** Triangles du modèle répliqué (debug/tests). */
  tris: number;
  /** Dernière position reçue (cible de l'interpolation visuelle). */
  target: THREE.Vector3;
  yawTarget: number;
  state: string;
  hp: number;
  /** Vitesse estimée (m/s) depuis les deltas de snapshots — pilote le
   *  timeScale de locomotion (anti foot-sliding approché, limite documentée). */
  speed: number;
  lastSample: THREE.Vector3;
  lastSampleTime: number;
}

export class CoopSession {
  readonly role: CoopRole;
  readonly sessionId: string;
  /** Identifiant joueur : aléatoire en BroadcastChannel, **attribué par le
   *  serveur** en WebSocket (d'où l'écriture interne via `_peerId`). */
  private _peerId: string;
  /** Identifiant joueur courant (lecture seule pour l'extérieur). */
  get peerId(): string {
    return this._peerId;
  }
  readonly name: string;
  /** Transport utilisé — exposé pour les tests headless. */
  readonly transportKind: 'broadcast' | 'websocket';

  /** Groupe des zombies répliqués (client) — Game l'attache au groupe de
   *  zombies local pour que le raycast cosmétique du client s'y arrête. */
  readonly replicatedGroup = new THREE.Group();

  private transport: CoopTransport;
  /** URL du serveur WebSocket (null = BroadcastChannel) — conservée pour
   *  les reconnexions automatiques. */
  private readonly serverUrl: string | null;
  private readonly scene: THREE.Scene;
  private readonly callbacks: CoopCallbacks;
  /** Visuel du zombie répliqué (même GLB que l'hôte) — null = repli capsule. */
  private readonly zombieVisual: CoopZombieVisual | null;
  private readonly timers: number[] = [];
  private closed = false;
  private protocolStarted = false;

  // --- Reconnexion automatique (WebSocket uniquement) ---
  private readonly reconnectMaxAttempts: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly reconnectMaxDelayMs: number;
  private reconnectAttempts = 0;
  /** Total des tentatives depuis la construction (ne se réinitialise pas :
   *  observable de debug/tests même après une reconnexion aboutie). */
  private reconnectAttemptsTotal = 0;
  private reconnectTimer: number | null = null;
  /** Compteur de reconnexions abouties (debug/tests). */
  private reconnectSucceeded = 0;
  /** true = refus définitif (salon plein, connexion remplacée) ou leave() :
   *  plus aucune tentative de reconnexion. */
  private permanentClose = false;

  private peer: {
    id: string;
    name: string;
    state: CoopLocalState;
    lastSeen: number;
  } | null = null;

  /** Avatar distant (capsule + nom), créé à l'appariement. */
  private avatar: THREE.Group | null = null;
  private readonly avatarTarget = new THREE.Vector3();
  private avatarYawTarget = 0;

  /** Cible distante pour l'IA de l'hôte (mise à jour à chaque state reçu). */
  private readonly remoteTargetCache: CoopRemoteTarget = {
    position: new THREE.Vector3(),
    alive: false,
  };

  /** Zombies répliqués (client), indexés par l'id stable de l'hôte. */
  private readonly replicated = new Map<number, Replica>();
  private lastSnapshot: ZombieSnapshot | null = null;
  /** Repli « capsule » (secours si le modèle skinné est indisponible). */
  private readonly replicaGeo = new THREE.CapsuleGeometry(0.3, 1.2, 6, 12);
  private readonly replicaMatAlive = new THREE.MeshStandardMaterial({ color: 0x6f8f3f });
  private readonly replicaMatDead = new THREE.MeshStandardMaterial({ color: 0x555555 });
  /** Hitbox cosmétique invisible des répliques skinnées (raycast des tirs
   *  du client uniquement — aucun dégât local, l'hôte reste autoritaire). */
  private readonly replicaHitMaterial = new THREE.MeshBasicMaterial({ visible: false });
  private replicaHitGeo: THREE.CapsuleGeometry | null = null;

  /** Compteurs de debug (tests headless). */
  private shotsSent = 0;
  private shotsReceived = 0;
  private snapshotsSent = 0;
  private snapshotsReceived = 0;
  private damageSent = 0;
  private damageReceived = 0;
  private damageAcksReceived = 0;

  private readonly onUnload = (): void => this.leave();

  constructor(options: {
    role: CoopRole;
    sessionId: string;
    name: string;
    scene: THREE.Scene;
    callbacks: CoopCallbacks;
    /** URL du serveur WebSocket dédié (phase 8 suite) ; null/undefined =
     *  BroadcastChannel (défaut, même navigateur). */
    serverUrl?: string | null;
    /** Reconnexion automatique (WebSocket uniquement) : nombre d'essais et
     *  backoff exponentiel plafonné (défauts 10 essais, 0,5 s → 8 s). */
    reconnect?: {
      maxAttempts?: number;
      baseDelayMs?: number;
      maxDelayMs?: number;
    };
    /** Visuel du zombie répliqué (même GLB + clips que l'hôte) ; absent =
     *  repli capsule historique. */
    zombieVisual?: CoopZombieVisual | null;
  }) {
    this.role = options.role;
    this.sessionId = options.sessionId;
    this.name = options.name;
    this.scene = options.scene;
    this.callbacks = options.callbacks;
    this.zombieVisual = options.zombieVisual ?? null;
    this.reconnectMaxAttempts =
      options.reconnect?.maxAttempts ?? RECONNECT_DEFAULT_MAX_ATTEMPTS;
    this.reconnectBaseDelayMs =
      options.reconnect?.baseDelayMs ?? RECONNECT_BASE_DELAY_MS;
    this.reconnectMaxDelayMs =
      options.reconnect?.maxDelayMs ?? RECONNECT_MAX_DELAY_MS;
    this._peerId = Math.random().toString(36).slice(2, 10);
    this.scene.add(this.replicatedGroup);
    window.addEventListener('beforeunload', this.onUnload);
    window.addEventListener('pagehide', this.onUnload);

    this.serverUrl = options.serverUrl ?? null;
    if (this.serverUrl) {
      // Transport WebSocket : le protocole (hello + timers) ne démarre
      // qu'après attribution de l'identifiant par le serveur.
      this.transportKind = 'websocket';
      this.transport = this.connectTransport(null);
    } else {
      this.transportKind = 'broadcast';
      this.transport = new BroadcastChannelTransport(this.sessionId);
      this.transport.onMessage = (msg) => this.onMessage(msg);
      this.startProtocol();
    }
  }

  /**
   * Crée le transport WebSocket (première connexion ou reconnexion). Les
   * callbacks sont gardés par IDENTITÉ de transport : un événement tardif
   * d'une vieille socket (déjà remplacée) est ignoré — pas de double
   * reconnexion ni de faux « pair perdu ».
   * @param resumeId identifiant réclamé pour la reprise de session (null à
   *   la première connexion).
   */
  private connectTransport(resumeId: string | null): CoopTransport {
    const url = this.serverUrl!;
    const transport = new WebSocketTransport(
      url,
      this.sessionId,
      this.name,
      this.role,
      resumeId,
      (id) => {
        if (transport !== this.transport) return; // vieille socket : ignoré
        const isReconnect = resumeId !== null;
        this._peerId = id;
        if (isReconnect) {
          this.reconnectSucceeded++;
          this.reconnectAttempts = 0;
          this.callbacks.onReconnected?.();
        }
        if (!this.protocolStarted) this.startProtocol();
        else this.sendHello(); // re-pairage immédiat après reconnexion
      },
      () => {
        if (transport !== this.transport) return; // vieille socket : ignoré
        this.onTransportClosed();
      },
      (reason) => {
        if (transport !== this.transport) return;
        // Refus définitif : pas de reconnexion (salon plein, remplacée).
        this.permanentClose = true;
        if (this.peer) this.dropPeer(true);
        this.callbacks.onReconnectFailed?.(reason);
      },
    );
    transport.onMessage = (msg) => {
      if (transport === this.transport) this.onMessage(msg);
    };
    return transport;
  }

  /** Démarre les timers réseau et le hello initial. En WebSocket, appelé
   *  après réception de l'identifiant attribué par le serveur. */
  private startProtocol(): void {
    if (this.protocolStarted || this.closed) return;
    this.protocolStarted = true;
    // Timers réseau dédiés (setInterval) : découplés de la boucle de rendu,
    // qui tourne à ~3 fps en headless logiciel — la synchro reste à 10 Hz.
    this.timers.push(
      window.setInterval(() => {
        if (!this.peer && !this.closed) this.sendHello();
      }, HELLO_INTERVAL_MS),
    );
    this.timers.push(window.setInterval(() => this.broadcastState(), STATE_INTERVAL_MS));
    if (this.role === 'host') {
      this.timers.push(window.setInterval(() => this.broadcastSnapshot(), SNAPSHOT_INTERVAL_MS));
    }
    this.timers.push(window.setInterval(() => this.checkTimeout(), TIMEOUT_CHECK_MS));
    this.sendHello();
  }

  /** Fermeture inattendue du transport WebSocket (serveur injoignable,
   *  coupure réseau) : on libère le pair comme sur un timeout, puis on
   *  programme la reconnexion automatique (backoff exponentiel plafonné).
   *  BroadcastChannel n'a pas de socket : ce chemin ne concerne que le
   *  transport WebSocket, qui est le seul à pouvoir se reconnecter. */
  private onTransportClosed(): void {
    if (this.closed) return;
    console.warn('[Coop] Connexion WebSocket fermée (serveur ou réseau)');
    if (this.peer) this.dropPeer(true);
    if (this.permanentClose) return; // refus définitif : pas de reconnexion
    this.scheduleReconnect();
  }

  /** Programme la prochaine tentative de reconnexion : backoff exponentiel
   *  plafonné (base × 2^essai, borné à maxDelayMs), nombre d'essais
   *  configurable. Chaque tentative réclame le MÊME identifiant au serveur
   *  (paramètre `resume`) pour reprises de session sans fantôme. */
  private scheduleReconnect(): void {
    if (this.closed || this.permanentClose) return;
    if (this.transportKind !== 'websocket' || !this.serverUrl) return;
    if (this.reconnectTimer !== null) return; // tentative déjà programmée
    if (this.reconnectAttempts >= this.reconnectMaxAttempts) {
      console.warn('[Coop] Reconnexion abandonnée : essais épuisés');
      this.callbacks.onReconnectFailed?.('Essais de reconnexion épuisés');
      return;
    }
    const delay = Math.min(
      this.reconnectBaseDelayMs * 2 ** this.reconnectAttempts,
      this.reconnectMaxDelayMs,
    );
    this.reconnectAttempts++;
    this.reconnectAttemptsTotal++;
    this.callbacks.onReconnecting?.(this.reconnectAttempts, delay);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed || this.permanentClose) return;
      this.transport = this.connectTransport(this._peerId);
    }, delay);
  }

  // --- Émission ------------------------------------------------------------

  private send(msg: CoopMessage): void {
    if (this.closed) return;
    this.transport.send(msg);
  }

  private sendHello(): void {
    this.send({ t: 'hello', from: this.peerId, name: this.name, role: this.role });
  }

  private broadcastState(): void {
    if (this.closed || !this.peer) return;
    this.send({ t: 'state', from: this.peerId, name: this.name, state: this.callbacks.getLocalState() });
  }

  private broadcastSnapshot(): void {
    if (this.closed || !this.peer) return;
    this.send({ t: 'zombies', from: this.peerId, snap: this.callbacks.getZombieSnapshot() });
    this.snapshotsSent++;
  }

  /** Signale un tir local au pair (traceur distant + dégâts côté hôte). */
  sendShot(info: ShotInfo): void {
    if (this.closed || !this.peer) return;
    this.send({
      t: 'shot',
      from: this.peerId,
      origin: [info.origin.x, info.origin.y, info.origin.z],
      dir: [info.dir.x, info.dir.y, info.dir.z],
      end: [info.endPoint.x, info.endPoint.y, info.endPoint.z],
      damage: info.damage,
    });
    this.shotsSent++;
  }

  /** Hôte : inflige des dégâts au joueur distant (zombie qui le frappe). */
  sendPlayerDamage(amount: number): void {
    if (this.closed || !this.peer || this.role !== 'host') return;
    this.send({ t: 'playerDamage', from: this.peerId, amount });
    this.damageSent++;
  }

  /** Hôte : crédite le client des points d'un kill qu'il a effectué. */
  sendScore(points: number): void {
    if (this.closed || !this.peer || this.role !== 'host') return;
    this.send({ t: 'score', from: this.peerId, points });
  }

  /** Cible distante pour ZombieManager (hôte) — null si pas de pair. */
  remoteTarget(): CoopRemoteTarget | null {
    return this.peer ? this.remoteTargetCache : null;
  }

  // --- Réception -----------------------------------------------------------

  private onMessage(msg: CoopMessage): void {
    if (this.closed) return;
    if (!msg || typeof msg !== 'object' || typeof msg.from !== 'string') return;
    if (msg.from === this.peerId) return; // ses propres messages (même onglet)

    switch (msg.t) {
      case 'hello':
        // 2 joueurs max : on n'accepte un nouveau pair que si le canal est libre.
        if (!this.peer || this.peer.id === msg.from) {
          this.setPeer(msg.from, msg.name);
          this.send({ t: 'welcome', from: this.peerId, name: this.name, role: this.role });
        }
        break;
      case 'welcome':
        if (!this.peer || this.peer.id === msg.from) this.setPeer(msg.from, msg.name);
        break;
      case 'state':
        if (this.peer?.id === msg.from) {
          this.peer.lastSeen = performance.now();
          this.peer.name = msg.name;
          this.peer.state = msg.state;
          this.avatarTarget.set(msg.state.x, msg.state.y, msg.state.z);
          this.avatarYawTarget = msg.state.yaw;
          this.remoteTargetCache.position.set(msg.state.x, msg.state.y, msg.state.z);
          this.remoteTargetCache.alive = msg.state.alive;
        }
        break;
      case 'shot':
        if (this.peer?.id === msg.from) {
          this.peer.lastSeen = performance.now();
          this.shotsReceived++;
          this.callbacks.onRemoteShot({
            origin: new THREE.Vector3(...msg.origin),
            dir: new THREE.Vector3(...msg.dir),
            endPoint: new THREE.Vector3(...msg.end),
            damage: msg.damage,
            fromName: this.peer.name,
          });
        }
        break;
      case 'zombies':
        if (this.role === 'client' && this.peer?.id === msg.from) {
          this.peer.lastSeen = performance.now();
          this.snapshotsReceived++;
          this.lastSnapshot = msg.snap;
          this.applySnapshot(msg.snap);
          this.callbacks.onSnapshot(msg.snap);
        }
        break;
      case 'playerDamage':
        if (this.role === 'client' && this.peer?.id === msg.from) {
          this.peer.lastSeen = performance.now();
          this.damageReceived++;
          this.callbacks.onRemoteDamage(msg.amount);
          // Accusé de réception : les dégâts infligés au joueur distant
          // remontent à l'hôte (santé résultante incluse).
          this.send({
            t: 'damaged',
            from: this.peerId,
            amount: msg.amount,
            health: this.callbacks.getLocalState().health,
          });
        }
        break;
      case 'damaged':
        if (this.role === 'host' && this.peer?.id === msg.from) {
          this.peer.lastSeen = performance.now();
          this.damageAcksReceived++;
          this.peer.state.health = msg.health;
        }
        break;
      case 'score':
        if (this.role === 'client' && this.peer?.id === msg.from) {
          this.callbacks.onScore(msg.points);
        }
        break;
      case 'bye':
        if (this.peer?.id === msg.from) this.dropPeer(true);
        break;
    }
  }

  private setPeer(id: string, name: string): void {
    if (this.peer?.id === id) {
      this.peer.name = name;
      this.peer.lastSeen = performance.now();
      return;
    }
    this.peer = {
      id,
      name,
      state: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0, health: 100, alive: true },
      lastSeen: performance.now(),
    };
    this.avatar = this.buildAvatar(name);
    this.avatar.position.copy(this.avatarTarget);
    this.scene.add(this.avatar);
    this.callbacks.onPeerJoin(name);
  }

  private dropPeer(notify: boolean): void {
    const name = this.peer?.name ?? 'Coéquipier';
    this.peer = null;
    if (this.avatar) {
      this.scene.remove(this.avatar);
      this.avatar = null;
    }
    // Sans hôte, plus de snapshots : les répliques sont retirées.
    for (const r of this.replicated.values()) this.removeReplica(r);
    this.replicated.clear();
    this.lastSnapshot = null;
    if (notify) this.callbacks.onPeerLeave(name);
  }

  /** Retire une réplique du groupe (arrêt de son mixer inclus). */
  private removeReplica(r: Replica): void {
    r.mixer?.stopAllAction();
    this.replicatedGroup.remove(r.group);
  }

  private checkTimeout(): void {
    if (this.closed || !this.peer) return;
    if (performance.now() - this.peer.lastSeen > PEER_TIMEOUT_MS) this.dropPeer(true);
  }

  // --- Représentation visuelle ---------------------------------------------

  /** Avatar du joueur distant : capsule + repère avant + nom au-dessus. */
  private buildAvatar(name: string): THREE.Group {
    const group = new THREE.Group();
    group.userData.coopAvatar = true; // comptage anti-fantôme (debug/tests)
    const body = new THREE.Mesh(
      new THREE.CapsuleGeometry(0.35, 0.9, 6, 12),
      new THREE.MeshStandardMaterial({ color: 0x4a90d9 }),
    );
    body.position.y = 0.8; // 1,6 m au total, origine du groupe au sol
    body.castShadow = true;
    group.add(body);
    // Repère « arme » devant (-Z local = avant quand rotation.y = yaw) :
    // rend la rotation du joueur distant lisible.
    const nose = new THREE.Mesh(
      new THREE.BoxGeometry(0.1, 0.1, 0.55),
      new THREE.MeshStandardMaterial({ color: 0x222831 }),
    );
    nose.position.set(0.22, 1.15, -0.5);
    group.add(nose);
    const label = makeLabelSprite(name);
    label.position.y = 2.1;
    group.add(label);
    return group;
  }

  /** Applique un snapshot hôte aux zombies répliqués (client) : positions/
   *  rotations deviennent les cibles de l'interpolation douce, PV suivis,
   *  clip d'animation rejoué d'après le nom répliqué (`anim`) ou l'état. */
  private applySnapshot(snap: ZombieSnapshot): void {
    const seen = new Set<number>();
    const now = performance.now();
    for (const e of snap.list) {
      seen.add(e.id);
      let r = this.replicated.get(e.id);
      if (!r) {
        r = this.buildReplica(e);
        this.replicated.set(e.id, r);
      }
      // Vitesse estimée depuis les deltas de snapshots (pilote le timeScale
      // de locomotion) — lissée pour absorber le bruit d'arrondi du 10 Hz.
      const dtSample = (now - r.lastSampleTime) / 1000;
      if (dtSample > 0.01) {
        TMP_VEC.set(e.x, e.y, e.z);
        const inst = r.lastSample.distanceTo(TMP_VEC) / dtSample;
        r.speed = THREE.MathUtils.damp(r.speed, inst, 5, dtSample);
        r.lastSample.copy(TMP_VEC);
        r.lastSampleTime = now;
      }
      r.target.set(e.x, e.y, e.z);
      r.yawTarget = e.yaw;
      r.hp = e.hp;
      r.state = e.state;
      if (r.kind === 'capsule') this.applyCapsuleState(r);
      else this.playReplicaClip(r, this.replicaClipName(r, e));
    }
    // Zombies absents du snapshot : cadavres ensevelis côté hôte → on retire.
    for (const [id, r] of this.replicated) {
      if (!seen.has(id)) {
        this.removeReplica(r);
        this.replicated.delete(id);
      }
    }
  }

  /**
   * Construit une réplique de zombie : clone skinné du MÊME GLB que l'hôte
   * (normalisation identique à ZombieManager.spawnAt : hauteur de config,
   * centré en XZ, pieds au sol), hitbox cosmétique invisible pour le raycast
   * des tirs du client, et mixer d'animation avec les clips du GLB.
   * Repli « capsule » historique si le prototype est indisponible.
   */
  private buildReplica(e: ZombieSnapshotEntry): Replica {
    const group = new THREE.Group();
    group.position.set(e.x, e.y, e.z);
    const visual = this.zombieVisual;
    let model: THREE.Object3D | null = null;
    let mixer: THREE.AnimationMixer | null = null;
    const actions: Record<string, THREE.AnimationAction> = {};
    let skinned = false;
    let tris = 0;
    let mesh: THREE.Mesh;

    if (visual?.proto) {
      model = skeletonClone(visual.proto);
      const box = new THREE.Box3().setFromObject(model);
      const size = box.getSize(new THREE.Vector3());
      const s = size.y > 0 ? visual.config.height / size.y : 1;
      model.scale.setScalar(s);
      model.updateMatrixWorld(true);
      const scaled = new THREE.Box3().setFromObject(model);
      const center = scaled.getCenter(new THREE.Vector3());
      model.position.set(-center.x, -scaled.min.y, -center.z);
      model.traverse((o) => {
        const m = o as THREE.Mesh;
        if (!m.isMesh) return;
        m.castShadow = true;
        m.receiveShadow = true;
        m.frustumCulled = false; // bounding sphere skinnée souvent fausse
        m.raycast = () => {}; // le raycast utilise la hitbox cosmétique
        if ((o as THREE.SkinnedMesh).isSkinnedMesh) {
          skinned = true;
          const geo = m.geometry;
          tris += (geo.index ? geo.index.count : geo.attributes.position.count) / 3;
        }
      });
      group.add(model);
      // Mixer sur le groupe, comme l'hôte (ZombieManager.spawnAt).
      mixer = new THREE.AnimationMixer(group);
      for (const clip of visual.clips) actions[clip.name] = mixer.clipAction(clip);
      // Hitbox cosmétique invisible : c'est elle que le raycast des tirs du
      // client teste (impact/traceur). findHit ne la reconnaît pas → aucun
      // dégât local, l'hôte reste autoritaire sur les dégâts.
      if (!this.replicaHitGeo) {
        const c = visual.config;
        this.replicaHitGeo = new THREE.CapsuleGeometry(
          c.radius,
          Math.max(c.height - 2 * c.radius, 0.1),
          4,
          8,
        );
      }
      mesh = new THREE.Mesh(this.replicaHitGeo, this.replicaHitMaterial);
      mesh.position.y = visual.config.height / 2;
      mesh.visible = false; // non rendue ; le raycast teste quand même
      group.add(mesh);
    } else {
      // Repli historique : capsule visible (modèle skinné indisponible).
      mesh = new THREE.Mesh(this.replicaGeo, this.replicaMatAlive);
      mesh.position.y = 0.9; // capsule de 1,8 m, origine au sol
      mesh.castShadow = true;
      group.add(mesh);
    }

    this.replicatedGroup.add(group);
    return {
      group,
      mesh,
      model,
      mixer,
      actions,
      current: null,
      kind: model ? 'skinned' : 'capsule',
      skinned,
      tris: Math.round(tris),
      target: new THREE.Vector3(e.x, e.y, e.z),
      yawTarget: e.yaw,
      state: e.state,
      hp: e.hp,
      speed: visual?.config.speed ?? 0,
      lastSample: new THREE.Vector3(e.x, e.y, e.z),
      lastSampleTime: performance.now(),
    };
  }

  /** Nom du clip à jouer pour une entrée de snapshot : le clip courant de
   *  l'hôte s'il est répliqué (`anim`), sinon une correspondance état → clip
   *  (repli pour un hôte plus ancien qui ne réplique pas `anim`). */
  private replicaClipName(r: Replica, e: ZombieSnapshotEntry): string | null {
    if (e.anim) return e.anim;
    const clips = this.zombieVisual?.config.clips;
    if (!clips) return null;
    switch (e.state) {
      case 'spawning':
        return clips.spawn;
      case 'attack':
        return clips.attack;
      case 'stagger':
        return clips.hit;
      case 'dead':
        return clips.death;
      case 'chase':
        return r.speed > 1.5 ? clips.run : clips.walk;
      default:
        return null;
    }
  }

  /** Joue un clip sur une réplique skinnée (crossfade 0,2 s comme l'hôte).
   *  Les clips d'action (attaque, morsure, hit, mort, spawn) sont joués UNE
   *  fois puis figés sur leur dernière image ; la locomotion boucle avec un
   *  timeScale estimé depuis la vitesse mesurée entre snapshots.
   *  Limites documentées : la phase dans le clip n'est PAS synchronisée avec
   *  l'hôte (un clip répliqué redémarre à sa transition), et un enchaînement
   *  du MÊME clip d'action côté hôte n'est pas rejoué à l'identique. */
  private playReplicaClip(r: Replica, name: string | null): void {
    if (!name || !r.mixer || r.current === name) return;
    const next = r.actions[name];
    if (!next) return;
    const prev = r.current ? r.actions[r.current] : null;
    const cfg = this.zombieVisual!.config;
    const once =
      name === cfg.clips.attack ||
      name === cfg.clips.bite ||
      name === cfg.clips.hit ||
      name === cfg.clips.death ||
      name === cfg.clips.spawn;
    next.reset();
    next.setLoop(once ? THREE.LoopOnce : THREE.LoopRepeat, once ? 1 : Infinity);
    next.clampWhenFinished = once;
    next.enabled = true;
    if (name === cfg.clips.death) next.timeScale = 1.35; // comme l'hôte
    else if (once) next.timeScale = 1;
    else if (name === cfg.clips.walk || name === cfg.clips.run) {
      // Anti foot-sliding approché : l'hôte utilise sa vitesse simulée
      // exacte ; la réplique estime la sienne depuis les snapshots.
      const natural = name === cfg.clips.run ? cfg.runClipSpeed : cfg.walkClipSpeed;
      next.timeScale = THREE.MathUtils.clamp(r.speed / natural, 0.5, 2);
    }
    if (prev && prev !== next) next.crossFadeFrom(prev, 0.2, false);
    next.play();
    r.current = name;
  }

  /** Apparence d'une réplique « capsule » de secours selon l'état répliqué
   *  (mort = capsule couchée). Utilisée uniquement sans modèle skinné. */
  private applyCapsuleState(r: Replica): void {
    if (r.state === 'dead') {
      r.mesh.material = this.replicaMatDead;
      r.mesh.rotation.x = -Math.PI / 2;
      r.mesh.position.y = 0.3;
    } else {
      r.mesh.material = this.replicaMatAlive;
      r.mesh.rotation.x = 0;
      r.mesh.position.y = 0.9;
    }
  }

  /**
   * Interpolation visuelle des avatars/répliques vers leurs dernières
   * positions reçues (positions ET rotations, par le plus court chemin) et
   * avance des mixers d'animation des répliques skinnées. Appelé chaque
   * frame par Game ; le réseau lui-même tourne sur des timers dédiés
   * (indépendants du fps de rendu).
   */
  update(dt: number): void {
    if (this.closed) return;
    if (this.avatar && this.peer) {
      const p = this.avatar.position;
      p.x = THREE.MathUtils.damp(p.x, this.avatarTarget.x, 14, dt);
      p.y = THREE.MathUtils.damp(p.y, this.avatarTarget.y, 14, dt);
      p.z = THREE.MathUtils.damp(p.z, this.avatarTarget.z, 14, dt);
      this.avatar.rotation.y = dampAngle(this.avatar.rotation.y, this.avatarYawTarget, 14, dt);
    }
    for (const r of this.replicated.values()) {
      const p = r.group.position;
      p.x = THREE.MathUtils.damp(p.x, r.target.x, 14, dt);
      p.y = THREE.MathUtils.damp(p.y, r.target.y, 14, dt);
      p.z = THREE.MathUtils.damp(p.z, r.target.z, 14, dt);
      r.group.rotation.y = dampAngle(r.group.rotation.y, r.yawTarget, 14, dt);
      r.mixer?.update(dt);
    }
  }

  // --- Cycle de vie ----------------------------------------------------------

  /** Déconnexion propre : bye immédiat, timers arrêtés, avatar retiré.
   *  Annule aussi toute reconnexion programmée (leave() est définitif). */
  leave(): void {
    if (this.closed) return;
    if (this.peer) this.send({ t: 'bye', from: this.peerId, name: this.name });
    this.closed = true;
    this.permanentClose = true;
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const t of this.timers) window.clearInterval(t);
    this.timers.length = 0;
    this.dropPeer(false);
    this.transport.close();
    window.removeEventListener('beforeunload', this.onUnload);
    window.removeEventListener('pagehide', this.onUnload);
  }

  /** État de debug (tests headless) : pairs, répliques, compteurs. */
  getDebugState(): Record<string, unknown> {
    return {
      role: this.role,
      sessionId: this.sessionId,
      transport: this.transportKind,
      peerId: this.peerId,
      name: this.name,
      closed: this.closed,
      paired: this.peer !== null,
      avatarInScene: this.avatar !== null && this.avatar.parent === this.scene,
      /** Nombre de groupes avatar dans la scène : 1 max, prouve l'absence
       *  de fantôme après une reprise de session (debug/tests). */
      avatarGroupsInScene: this.scene.children.filter((o) => o.userData.coopAvatar).length,
      /** Enfants du groupe répliqué : doit égaler replicatedZombies. */
      replicatedGroupChildren: this.replicatedGroup.children.length,
      /** Reconnexion automatique (WebSocket) : backoff et compteurs. */
      reconnect: {
        active: this.reconnectTimer !== null,
        attempts: this.reconnectAttempts,
        attemptsTotal: this.reconnectAttemptsTotal,
        maxAttempts: this.reconnectMaxAttempts,
        baseDelayMs: this.reconnectBaseDelayMs,
        maxDelayMs: this.reconnectMaxDelayMs,
        succeeded: this.reconnectSucceeded,
        permanentClose: this.permanentClose,
      },
      peer: this.peer
        ? {
            id: this.peer.id,
            name: this.peer.name,
            x: +this.peer.state.x.toFixed(2),
            y: +this.peer.state.y.toFixed(2),
            z: +this.peer.state.z.toFixed(2),
            yaw: +this.peer.state.yaw.toFixed(3),
            health: this.peer.state.health,
            alive: this.peer.state.alive,
            lastSeenAgeMs: Math.round(performance.now() - this.peer.lastSeen),
          }
        : null,
      replicatedZombies: this.replicated.size,
      replicated: [...this.replicated.entries()].map(([id, r]) => ({
        id,
        x: +r.target.x.toFixed(2),
        y: +r.target.y.toFixed(2),
        z: +r.target.z.toFixed(2),
        state: r.state,
        hp: r.hp,
        /** 'skinned' = vrai modèle GLB répliqué, 'capsule' = repli. */
        kind: r.kind,
        skinned: r.skinned,
        tris: r.tris,
        /** Clip d'animation actuellement rejoué (nom), null si aucun. */
        clip: r.current,
        speed: +r.speed.toFixed(2),
      })),
      lastSnapshot: this.lastSnapshot
        ? {
            wave: this.lastSnapshot.wave,
            remaining: this.lastSnapshot.remaining,
            count: this.lastSnapshot.list.length,
          }
        : null,
      counters: {
        shotsSent: this.shotsSent,
        shotsReceived: this.shotsReceived,
        snapshotsSent: this.snapshotsSent,
        snapshotsReceived: this.snapshotsReceived,
        damageSent: this.damageSent,
        damageReceived: this.damageReceived,
        damageAcksReceived: this.damageAcksReceived,
      },
    };
  }
}
