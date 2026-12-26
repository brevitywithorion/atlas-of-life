import { Component, type ReactNode } from "react";
/** Leaves the address behind: a link that broke the page would break it again. */
function startAgain() {
  history.replaceState(null, "", location.pathname + location.search);
  location.reload();
}
/** Catches a surface that fails to draw, so that it never takes the map and the page with it. */
export class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="map-error" role="alert">
        <p>Part of the atlas could not be shown. The map still works.</p>
        <button type="button" onClick={startAgain}>
          Start again
        </button>
      </div>
    );
  }
}
