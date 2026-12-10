// A server may know newer styles than this client. Only render bundled sprites.
const styles = ["debut", "combo", "boss", "precise", "regular", "builder", "sprint", "veteran", "studio", "month", "author", "neighbor"];
function outfitSrc(id) {
  return styles.includes(id) ? "/assets/workshop/duck-" + id + ".png" : "";
}
module.exports = { outfitSrc };
