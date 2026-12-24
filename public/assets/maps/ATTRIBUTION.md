# Romaniargues — sources, licences et limites

## Emprise du prototype

- Lieu : hameau de **Romaniargues**, commune d'**Allanche** (Cantal, code INSEE `15001`).
- Centre WGS84 : `45.24839, 2.91630` (node OSM `2080190201`).
- Zone jouable : **800 × 800 m**.
- Bbox Overpass (`south,west,north,east`) : `45.244796755,2.911196211,45.251983245,2.921403789`.
- Projection locale : `x = est`, `z = sud`, donc le nord est `-Z`.
- Contenu : 47 emprises `building`, 28 tronçons de routes, 3 zones landuse/natural, 3 tronçons de cours d’eau, 50 arbres procéduraux placés dans les zones OSM, 18 points de spawn et 10 points de pickups.

## OpenStreetMap / Geofabrik

- Source : [extrait Geofabrik Auvergne](https://download.geofabrik.de/europe/france/auvergne/auvergne-latest.osm.pbf).
- Licence : **Open Database License 1.0 (ODbL)** — <https://opendatacommons.org/licenses/odbl/1-0/>.
- Attribution requise : **© OpenStreetMap contributors** — <https://www.openstreetmap.org/copyright>.
- `romaniargues.json` est une base dérivée des ways OSM ; les obligations ODbL, notamment l’attribution et le partage à l’identique des bases dérivées, doivent être évaluées lors de sa redistribution.
- Les ways sont filtrés/clippés à la bbox. Les relations multipolygon ne sont pas encore importées. Les tags personnels ou de contact (`phone`, `operator`, `contact:*`) sont exclus du fichier runtime.

## Relief IGN / Géoplateforme

- Service : API **Calcul altimétrique** de la Géoplateforme :
  `https://data.geopf.fr/altimetrie/1.0/calcul/alti/rest/elevation.json`.
- Ressource : `ign_rge_alti_wld` (**RGE ALTI®**, IGN).
- Licence : **Licence Ouverte / Open Licence 2.0** —
  <https://www.etalab.gouv.fr/licence-ouverte-open-licence/>.
- Attribution : **IGN — RGE ALTI®, via la Géoplateforme**.
- Échantillonnage : grille de **25 × 25 = 625 points** sur la bbox.
- Altitudes absolues de la grille : **992,05 à 1089,89 m**. Le runtime soustrait
  **1026,52 m** (`metadata.elevationOffsetMeters`) pour travailler près de `y = 0` ;
  les hauteurs relatives vont donc de **-34,47 à +63,37 m**.
- `getGroundHeight()` utilise la même interpolation barycentrique que les deux
  triangles rendus par cellule. `getRenderedGroundHeight()` permet de la vérifier
  par raycast dans `.cache/verify_romaniargues.cjs`.

## Limites assumées du graybox

- Bâtiments en **volumes pleins**, sans intérieurs, portes ou escaliers.
- Hauteurs absentes d’OSM **estimées** (4,2 m par défaut, 5,5 m pour certains
  bâtiments agricoles) ; ce ne sont pas des mesures LiDAR.
- Colliders **AABB** : ils peuvent être plus larges qu’un polygone orienté.
- Fondations étendues jusqu’au point bas de chaque emprise pour éviter les
  bâtiments flottants sur les pentes.
- Arbres simplifiés et positions procédurales déterministes dans les zones
  `forest`/`scrub` OSM ; pas de scan forestier individuel.
- Pas d’orthophoto ni de texture satellite redistribuée dans ce prototype.
- IA de poursuite directe, sans pathfinding ni line-of-sight complet : Phase 3.
- Romaniargues est un lieu réel encore habité/exploité. L’utiliser comme base
  géométrique et paysagère, avec des noms fictifs dans le scénario du jeu.
