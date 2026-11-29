'use strict';

/**
 * Substituto do `webrtc-polyfill` no binário do sidecar.
 *
 * O pacote original é ESM e usa *top-level await*, o que o Node não consegue
 * carregar de forma síncrona dentro de um executável único (SEA). Ele só serve
 * aos *peers* WebRTC do WebTorrent — os peers de navegador.
 *
 * O torrent segue funcionando normalmente por TCP, uTP e DHT, que é como um
 * cliente de desktop se conecta. Se algo tentar mesmo assim abrir um peer
 * WebRTC, o erro é claro em vez de um "undefined is not a constructor".
 *
 * (No build Electron nada disso se aplica: lá o pacote original é usado.)
 */

function indisponivel(nome) {
  return class {
    constructor() {
      throw new Error(
        `${nome} indisponível nesta versão: peers WebRTC não são suportados no núcleo ` +
        'empacotado. O torrent continua por TCP/uTP/DHT.'
      );
    }
  };
}

const RTCPeerConnection = indisponivel('RTCPeerConnection');
const RTCSessionDescription = indisponivel('RTCSessionDescription');
const RTCIceCandidate = indisponivel('RTCIceCandidate');
const RTCDataChannel = indisponivel('RTCDataChannel');

module.exports = {
  RTCPeerConnection, RTCSessionDescription, RTCIceCandidate, RTCDataChannel,
  default: { RTCPeerConnection, RTCSessionDescription, RTCIceCandidate, RTCDataChannel }
};
