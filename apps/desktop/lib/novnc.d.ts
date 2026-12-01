declare module "@novnc/novnc" {
  interface Credentials {
    username?: string;
    password?: string;
    target?: string;
  }

  interface RfbOptions {
    credentials?: Credentials;
    shared?: boolean;
    wsProtocols?: string[];
    repeaterID?: string;
  }

  export default class RFB extends EventTarget {
    constructor(target: HTMLElement, url: string | WebSocket, options?: RfbOptions);
    viewOnly: boolean;

    focusOnClick: boolean;

    clipViewport: boolean;

    scaleViewport: boolean;

    resizeSession: boolean;

    background: string;
    disconnect(): void;
    sendCredentials(credentials: Credentials): void;
    clipboardPasteFrom(text: string): void;
    focus(): void;
    blur(): void;
  }
}
