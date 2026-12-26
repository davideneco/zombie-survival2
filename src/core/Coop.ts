import * as THREE from 'three/webgpu';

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
 * Rôles :
 * - **hôte** (`?coop=host`) : simule les zombies (IA, vagues, dégâts) comme
 *   en solo, et diffuse leurs positions/états 10 fois par seconde.
 * - **client** (`?coop=join`) : ne fait PAS tourner sa propre IA de vagues ;
 *   il affiche les zombies répliqués (capsules) et délègue ses tirs à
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
 * - zombies: snapshot hôte → client (positions, états, PV, vague), 10 Hz
 * - playerDamage : hôte → client (un zombie de l'hôte a frappé le client)
 * - damaged      : client → hôte (accusé : les dégâts subis remontent à
 *                  l'hôte, qui connaît ainsi la santé du joueur distant)
 * - score        : hôte → client (points d'un kill effectué par le client)
 * - bye          : déconnexion volontaire ; sinon timeout de 3 s sans nouvelle
 *
 * Limites assumées de cette v1 (documentées dans le rapport) :
 * - 2 joueurs maximum (le premier pair rencontré est conservé) ;
 * - zombies répliqués = capsules simples (pas de réplication des modèles
 *   skinnés ni des animations) ;
 * - tirs de mêlée (couteau) non répliqués ; drones et pickups restent locaux.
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

// --- Transports (phase 8 suite) ---------------------------------------------

/** Messages de contrôle émis par le serveur WebSocket (hors protocole
 *  entre pairs) : attribution d'identifiant et refus de salon plein. */
type CoopServerControl =
  | { t: 'assigned'; id: string; session: string }
  | { t: 'rejected'; reason: string };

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
    /** Appelé avec l'identifiant attribué par le serveur. */
    onAssigned: (id: string) => void,
    /** Appelé si la socket se ferme sans `close()` volontaire. */
    onClosed: () => void,
  ) {
    const target = new URL(url);
    target.searchParams.set('session', sessionId);
    target.searchParams.set('name', name);
    target.searchParams.set('role', role);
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
        return; // la socket va se fermer -> onClosed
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
  mesh: THREE.Mesh;
  /** Dernière position reçue (cible de l'interpolation visuelle). */
  target: THREE.Vector3;
  yawTarget: number;
  state: string;
  hp: number;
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

  private readonly transport: CoopTransport;
  private readonly scene: THREE.Scene;
  private readonly callbacks: CoopCallbacks;
  private readonly timers: number[] = [];
  private closed = false;
  private protocolStarted = false;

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
  private readonly replicaGeo = new THREE.CapsuleGeometry(0.3, 1.2, 6, 12);
  private readonly replicaMatAlive = new THREE.MeshStandardMaterial({ color: 0x6f8f3f });
  private readonly replicaMatDead = new THREE.MeshStandardMaterial({ color: 0x555555 });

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
  }) {
    this.role = options.role;
    this.sessionId = options.sessionId;
    this.name = options.name;
    this.scene = options.scene;
    this.callbacks = options.callbacks;
    this._peerId = Math.random().toString(36).slice(2, 10);
    this.scene.add(this.replicatedGroup);
    window.addEventListener('beforeunload', this.onUnload);
    window.addEventListener('pagehide', this.onUnload);

    const serverUrl = options.serverUrl ?? null;
    if (serverUrl) {
      // Transport WebSocket : le protocole (hello + timers) ne démarre
      // qu'après attribution de l'identifiant par le serveur.
      this.transportKind = 'websocket';
      this.transport = new WebSocketTransport(
        serverUrl,
        this.sessionId,
        this.name,
        this.role,
        (id) => {
          this._peerId = id;
          this.startProtocol();
        },
        () => this.onTransportClosed(),
      );
      this.transport.onMessage = (msg) => this.onMessage(msg);
    } else {
      this.transportKind = 'broadcast';
      this.transport = new BroadcastChannelTransport(this.sessionId);
      this.transport.onMessage = (msg) => this.onMessage(msg);
      this.startProtocol();
    }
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
   *  salon refusé, coupure réseau) : on libère le pair comme sur un timeout. */
  private onTransportClosed(): void {
    if (this.closed) return;
    console.warn('[Coop] Connexion WebSocket fermée (serveur ou réseau)');
    if (this.peer) this.dropPeer(true);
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
    for (const r of this.replicated.values()) this.replicatedGroup.remove(r.group);
    this.replicated.clear();
    this.lastSnapshot = null;
    if (notify) this.callbacks.onPeerLeave(name);
  }

  private checkTimeout(): void {
    if (this.closed || !this.peer) return;
    if (performance.now() - this.peer.lastSeen > PEER_TIMEOUT_MS) this.dropPeer(true);
  }

  // --- Représentation visuelle ---------------------------------------------

  /** Avatar du joueur distant : capsule + repère avant + nom au-dessus. */
  private buildAvatar(name: string): THREE.Group {
    const group = new THREE.Group();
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

  /** Applique un snapshot hôte aux capsules répliquées (client). */
  private applySnapshot(snap: ZombieSnapshot): void {
    const seen = new Set<number>();
    for (const e of snap.list) {
      seen.add(e.id);
      let r = this.replicated.get(e.id);
      if (!r) {
        const group = new THREE.Group();
        const mesh = new THREE.Mesh(this.replicaGeo, this.replicaMatAlive);
        mesh.position.y = 0.9; // capsule de 1,8 m, origine au sol
        mesh.castShadow = true;
        group.add(mesh);
        group.position.set(e.x, e.y, e.z);
        this.replicatedGroup.add(group);
        r = {
          group,
          mesh,
          target: new THREE.Vector3(e.x, e.y, e.z),
          yawTarget: e.yaw,
          state: e.state,
          hp: e.hp,
        };
        this.replicated.set(e.id, r);
        this.applyReplicaState(r);
      }
      r.target.set(e.x, e.y, e.z);
      r.yawTarget = e.yaw;
      r.hp = e.hp;
      if (r.state !== e.state) {
        r.state = e.state;
        this.applyReplicaState(r);
      }
    }
    // Zombies absents du snapshot : cadavres ensevelis côté hôte → on retire.
    for (const [id, r] of this.replicated) {
      if (!seen.has(id)) {
        this.replicatedGroup.remove(r.group);
        this.replicated.delete(id);
      }
    }
  }

  /** Apparence d'une réplique selon l'état répliqué (mort = capsule couchée). */
  private applyReplicaState(r: Replica): void {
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
   * positions reçues. Appelé chaque frame par Game ; le réseau lui-même
   * tourne sur des timers dédiés (indépendants du fps de rendu).
   */
  update(dt: number): void {
    if (this.closed) return;
    if (this.avatar && this.peer) {
      const p = this.avatar.position;
      p.x = THREE.MathUtils.damp(p.x, this.avatarTarget.x, 14, dt);
      p.y = THREE.MathUtils.damp(p.y, this.avatarTarget.y, 14, dt);
      p.z = THREE.MathUtils.damp(p.z, this.avatarTarget.z, 14, dt);
      this.avatar.rotation.y = this.avatarYawTarget;
    }
    for (const r of this.replicated.values()) {
      const p = r.group.position;
      p.x = THREE.MathUtils.damp(p.x, r.target.x, 14, dt);
      p.y = THREE.MathUtils.damp(p.y, r.target.y, 14, dt);
      p.z = THREE.MathUtils.damp(p.z, r.target.z, 14, dt);
      r.group.rotation.y = r.yawTarget;
    }
  }

  // --- Cycle de vie ----------------------------------------------------------

  /** Déconnexion propre : bye immédiat, timers arrêtés, avatar retiré. */
  leave(): void {
    if (this.closed) return;
    if (this.peer) this.send({ t: 'bye', from: this.peerId, name: this.name });
    this.closed = true;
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
