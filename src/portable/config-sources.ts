/** Trim a value to a non-empty string, or return `undefined` for non-strings and whitespace-only values. */
export function nonEmptyString(raw: unknown): string | undefined {
	const value = typeof raw === "string" ? raw.trim() : undefined;
	return value === "" ? undefined : value;
}

type SecretDescriptor =
	| { readonly kind: "value"; readonly value: string | undefined }
	| { readonly kind: "command"; readonly command: string };

function hasBrace(value: string): boolean {
	return value.includes("{") || value.includes("}");
}

function parseEnvVarReference(configured: string): string | undefined {
	if (!configured.startsWith("${")) {
		const name = nonEmptyString(configured.slice(1));
		return name !== undefined && !hasBrace(name) ? name : undefined;
	}
	if (!configured.endsWith("}")) {
		return undefined;
	}
	const name = nonEmptyString(configured.slice(2, -1));
	return name !== undefined && !hasBrace(name) ? name : undefined;
}

export function parseCommand(trimmed: string): string | undefined {
	return trimmed.startsWith("!") ? trimmed.slice(1).trim() : undefined;
}

function describeMalformedEnvRef(trimmed: string): string {
	if (trimmed.startsWith("${")) {
		if (!trimmed.endsWith("}")) {
			return trimmed.includes("}")
				? "Malformed secret source: expected a single ${ENV_VAR} reference."
				: 'Malformed secret source: missing closing "}" in ${ENV_VAR} reference.';
		}
		if (hasBrace(trimmed.slice(2, -1))) {
			return "Malformed secret source: expected a single ${ENV_VAR} reference.";
		}
	} else if (hasBrace(trimmed.slice(1))) {
		return "Malformed secret source: expected a single ${ENV_VAR} reference.";
	}
	return "Malformed secret source: environment variable name cannot be empty in $ENV_VAR or ${ENV_VAR}.";
}

/** Check the same source syntax as resolveSecretDescriptor without reading a secret. */
export function validateSecretSourceSyntax(value: string): string | undefined {
	const trimmed = value.trim();
	if (trimmed.startsWith("$") && parseEnvVarReference(trimmed) === undefined) {
		return describeMalformedEnvRef(trimmed);
	}
	return parseCommand(trimmed) === ""
		? 'Malformed secret source: expected a non-empty command after "!".'
		: undefined;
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
