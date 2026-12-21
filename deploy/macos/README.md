# Optional macOS service template

For a first exercise start the service in the foreground as described in the [service guide](../../service/README.md). The supplied [LaunchAgent template](org.paperbridge.manifest.plist.example) is optional and has not been installed during validation.

Replace all absolute-path placeholders with reviewed values. Use Node 24.24.0, private directories at mode `0700`, configuration and token files at `0600` and an isolated OpenList loopback mount. Use `plutil -lint` on the edited plist before loading it. The template starts on load, keeps the process running in the user's launch context and directs logs to private paths. A logged-out or sleeping host is a separate availability concern.

Stop the agent through its manager before enrollment, renewal, revocation, backup or upgrades. Confirm the writer has exited. The timeout in a service template cannot guarantee that all in-flight operations have completed. Never remove a lock automatically after a timeout. Follow the [recovery procedure](../../docs/operations.md). Keep one active writer per namespace and one owner of rotating provider credentials. The template does not install OpenList, configure the provider, or make a remote service public.
