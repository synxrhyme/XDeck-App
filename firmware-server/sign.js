// Signs XDeck firmware with Ed25519.
//   node sign.js keygen <private.pem> <public.pem>   creates a key pair (once; keep the private key out of every repo)
//   node sign.js sign <firmware.bin> <private.pem>    writes <firmware.bin>.sig (base64)
//   node sign.js verify <firmware.bin> <public.pem>   checks <firmware.bin>.sig
const crypto = require("crypto");
const fs = require("fs");

const [cmd, a, b] = process.argv.slice(2);

if (cmd == "keygen" && a && b) {
    if (fs.existsSync(a)) {
        throw new Error(a + " exists, not overwriting");
    }
    const { privateKey, publicKey } = crypto.generateKeyPairSync("ed25519");
    fs.writeFileSync(a, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
    fs.writeFileSync(b, publicKey.export({ type: "spki", format: "pem" }));
    console.log("wrote " + a + " and " + b);
}
else if (cmd == "sign" && a && b) {
    const signature = crypto.sign(null, fs.readFileSync(a), fs.readFileSync(b, "utf-8"));
    fs.writeFileSync(a + ".sig", signature.toString("base64") + "\n");
    console.log("wrote " + a + ".sig");
}
else if (cmd == "verify" && a && b) {
    const signature = Buffer.from(fs.readFileSync(a + ".sig", "utf-8").trim(), "base64");
    const ok = crypto.verify(null, fs.readFileSync(a), fs.readFileSync(b, "utf-8"), signature);
    console.log(ok ? "signature ok" : "SIGNATURE INVALID");
    process.exit(ok ? 0 : 1);
}
else {
    console.log("usage: node sign.js keygen <private.pem> <public.pem> | sign <bin> <private.pem> | verify <bin> <public.pem>");
    process.exit(1);
}
