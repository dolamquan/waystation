import { Component, type ReactNode } from 'react';

type Props = { readonly name: string; readonly children: ReactNode };
type State = { readonly error: string | null };

/**
 * Keeps a view that fails from blanking the whole window. The usual cause is an update while Waystation is open: the page's files
 * were replaced, or the page is newer than the running server. A class, because React has no other way to catch render errors.
 */
export class ViewBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: unknown): State {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  override render(): ReactNode {
    const { name, children } = this.props;
    if (this.state.error === null) return children;
    return <div className="detail-load-error" role="alert">
      <p>Couldn’t open {name}. Waystation may have been updated while it was open.</p>
      <p>Reload the page. If that doesn’t help, choose Quit Waystation from the tray icon and open it again.</p>
      <p>{this.state.error}</p>
      <button type="button" className="btn" onClick={() => window.location.reload()}>Reload</button>
    </div>;
  }
}
