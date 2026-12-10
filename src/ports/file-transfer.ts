// File transfer to the controlled host (drag a file onto the viewer,
// it lands on the remote desktop). Whether a host kind can receive
// files at all is a capability: HostTransport.supports('files').
// core and UI depend only on this interface; each host adapter
// implements it against whatever channel the host actually offers.
import type { SessionRef } from './host-transport.js';

/** A readable file, abstracted so core never touches DOM File. */
export interface FileSource {
  name: string;
  size: number;
  type: string;
  /** Read the byte range [offset, offset+length). */
  read(offset: number, length: number): Promise<Uint8Array>;
}

export interface FileTransfer {
  /**
   * Send one file to the host. Reports bytes acknowledged by the
   * host via onProgress; rejects with a TransportError on failure
   * and when the AbortSignal fires.
   */
  sendFile(
    session: SessionRef,
    file: FileSource,
    onProgress: (sentBytes: number) => void,
    signal: AbortSignal,
  ): Promise<void>;
}
