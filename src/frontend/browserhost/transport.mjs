// transport.mjs - BYTERA web browser: bare-mux transport with certificate exceptions
// ----------------------------------------------------------------------------
// Wraps the epoxy transport (TLS end to end over Wisp). Normally every https
// connection is verified strictly. For hosts the user explicitly accepted on the
// certificate warning page ("Accept the risk and continue", e.g. Proxmox or a
// switch with a self-signed certificate) a second epoxy client without
// certificate verification is used - ONLY for exactly these host:port entries.
//
// It also buffers request bodies (Content-Length instead of chunked upload).
//
// Options: { wisp: "<ws url>", cert_exceptions: ["10.10.10.100:8006", ...] }
import EpoxyTransport from "/js/vendor/epoxy-transport/dist/index.mjs";

// epoxy client that skips the certificate check (only used for accepted hosts)
class LenientEpoxy extends EpoxyTransport {
  setopt(options, opt) {
    super.setopt(options, opt);
    if (opt === "buffer_size") options.disable_certificate_validation = true;
  }
}

function hostKey(u) {
  try {
    const url = u instanceof URL ? u : new URL(String(u));
    const port = url.port || (/^(https|wss):$/.test(url.protocol) ? "443" : "80");
    return url.hostname.toLowerCase().replace(/^\[|\]$/g, "") + ":" + port;
  } catch (e) {
    return "";
  }
}

export default class ByteraTransport {
  ready = false;

  constructor(opts) {
    this.opts = opts || {};
    this.exceptions = new Set((this.opts.cert_exceptions || []).map((h) => String(h).toLowerCase()));
    this.strict = new EpoxyTransport({ wisp: this.opts.wisp });
    this.lenient = null;
  }

  async init() {
    await this.strict.init();
    if (this.exceptions.size) {
      this.lenient = new LenientEpoxy({ wisp: this.opts.wisp });
      await this.lenient.init();
    }
    this.ready = true;
  }

  async meta() {}

  pick(url) {
    return this.lenient && this.exceptions.has(hostKey(url)) ? this.lenient : this.strict;
  }

  async request(remote, method, body, headers, signal) {
    // Request bodies arrive as a stream; epoxy would send them chunked
    // (Transfer-Encoding: chunked). Many devices do not accept that (Proxmox
    // login hung at "Please wait…", embedded web servers of NAS, printers,
    // switches …) - so collect the body and send it with Content-Length.
    if (body && typeof body.getReader === "function") body = await new Response(body).arrayBuffer();
    else if (body instanceof Blob) body = await body.arrayBuffer();
    return this.pick(remote).request(remote, method, body, headers, signal);
  }

  connect(url, protocols, requestHeaders, onopen, onmessage, onclose, onerror) {
    return this.pick(url).connect(url, protocols, requestHeaders, onopen, onmessage, onclose, onerror);
  }
}
