# User Device Descriptors

A [device chain](user-device-state.md) entry's `encryptedDescriptor` says what
the device is, so a user can tell their devices apart without naming each one:
a platform
(`android`, `cli`, `desktop`, `ios`, or `web`) and an optional operating system
name of at most 64 UTF-8 bytes, trimmed, with no control (`Cc`) or format
(`Cf`) characters, such as bidi overrides and zero-width spaces
([`userDeviceDescriptor.ts`](../../packages/crypto/src/keying/userDeviceState/userDeviceDescriptor.ts)).
The new device chooses that name and the approval prompt and Devices list show
it, so a reader refuses such a descriptor as well as a writer. The Rust engine
lists the same format characters
([`device_keys.rs`](../../packages/core/crates/tearleads-engine/src/auth/device_keys.rs)),
and a test holds both lists to Unicode's.
It is sealed like a label, under its own key from the epoch secret, with
additional data binding the user and device, because any signed-in user can
read a chain. Its plaintext is canonical JSON with a version, at most 128
bytes. It is set when the device is added and, like a label, any active device
may correct or clear it later (`tearleads.devices.updateDescriptor`); otherwise
it is carried, re-sealed, and dropped to null like a label. It is the word of
whoever last wrote it, not an attestation: nothing proves the device is what it
claims, and a device that can rewrite it can already rename or remove devices.

An install describes itself at registration and recovery, and when a sign-in
adds it to the chain. For the sign-in its host sets `detectDeviceDescriptor` in
[`TearleadsOptions`](../../packages/client-sdk/src/TearleadsOptions.ts), which
the SDK asks each time it sends an enrollment. A sign-in never fails for want of
an answer, and waits two seconds for it at most: the entry then has no
descriptor. The standalone Rust CLI passes `cli` and its operating system's name
([`cli_device_descriptor()`](../../packages/core/crates/tearleads-cli/src/cmd_register.rs))
when registering an account (and authenticates subsequent commands directly
with the recovery key without enrolling extra ephemeral devices), so CLI
installs appear as the command line rather than as an unknown device. A paired
device is
described by its approver: the new device seals what it detected into the
pairing rendezvous under a key derived from the pairing nonce
([`devicePairingDescriptor.ts`](../../packages/crypto/src/keying/userDeviceState/devicePairingDescriptor.ts)),
which travels only out of band, so the server can withhold it but neither read
nor alter it. The approving device opens it, refuses one that does not open,
and asks its user to confirm or correct it. The new device enters the chain
with what it reported. A correction is a second change of the chain, right
after that, as one from the Devices list is; if it fails, the device is paired
and the page says that the correction may not have been saved.

The app detects the platform from its shell (the Capacitor native platform, or
the Electrobun desktop build, else a web browser) and the operating system from
the user agent and, where offered, its client hints
([`deviceDescriptor.ts`](../../packages/app/src/host/deviceDescriptor.ts)). It
leaves the operating system out rather than guess, so a frozen user-agent
version is dropped and an unknown system reads as none.
