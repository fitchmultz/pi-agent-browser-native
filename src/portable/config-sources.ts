export function nonEmptyString(raw: unknown): string | undefined {
	const value = typeof raw === "string" ? raw.trim() : undefined;
	return value === "" ? undefined : value;
}

type SecretDescriptor =
	| { readonly kind: "value"; readonly value: string | undefined }
	| { readonly kind: "command"; readonly command: string };

function parseEnvVarReference(configured: string): string | undefined {
	if (!configured.startsWith("${")) {
		return nonEmptyString(configured.slice(1));
	}
	return configured.endsWith("}") ? nonEmptyString(configured.slice(2, -1)) : undefined;
}

export function parseCommand(trimmed: string): string | undefined {
	return trimmed.startsWith("!") ? trimmed.slice(1).trim() : undefined;
}

export function resolveSecretDescriptor(
	configured: string | undefined,
	fallbackEnvName: string,
	env: Readonly<Record<string, string | undefined>>,
): SecretDescriptor {
	const trimmed = configured?.trim();
	if (trimmed === undefined || trimmed === "") {
		return { kind: "value", value: nonEmptyString(env[fallbackEnvName]) };
	}
	if (trimmed.startsWith("$")) {
		const name = parseEnvVarReference(trimmed);
		return { kind: "value", value: name === undefined ? undefined : nonEmptyString(env[name]) };
	}
	const command = parseCommand(trimmed);
	if (command !== undefined) {
		return command.length > 0 ? { kind: "command", command } : { kind: "value", value: undefined };
	}
	return { kind: "value", value: trimmed };
}

/** Check whether a configured secret or fallback env var is present without executing `!command`. */
export function hasConfiguredSecretSource(
	configured: string | undefined,
	fallbackEnvName: string,
	env: Readonly<Record<string, string | undefined>>,
): boolean {
	const descriptor = resolveSecretDescriptor(configured, fallbackEnvName, env);
	return descriptor.kind === "command" || descriptor.value !== undefined;
}
