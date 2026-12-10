import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { AgentSession } from "../core/agent-session.ts";
import { attachJsonlLineReader } from "./rpc/jsonl.ts";

const uuid = z.string().uuid();
const identity = z
	.object({
		registryId: z.string().regex(/^[a-f0-9]{32}$/),
		agentId: uuid,
		enrollment: z.string().regex(/^[1-9][0-9]*$/),
		hostId: uuid,
	})
	.strict();
const bindingSchema = identity.extend({ reefIncarnation: uuid, lifetimeId: uuid }).strict();
const scopeSchema = bindingSchema.extend({ operationId: uuid }).strict();
const base = z.object({ id: z.number().int().positive() });
const scopeRequest = base.extend({ scope: scopeSchema });
const commandSchema = z.discriminatedUnion("command", [
	scopeRequest.extend({ command: z.literal("authorize_prepare") }).strict(),
	scopeRequest.extend({ command: z.literal("apply_cutoff") }).strict(),
	scopeRequest.extend({ command: z.literal("read_drain") }).strict(),
	base.extend({ command: z.literal("disable") }).strict(),
	base.extend({ command: z.literal("prompt"), text: z.string().min(1).max(4096) }).strict(),
	base
		.extend({
			command: z.literal("admit"),
			binding: bindingSchema,
			messageId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
			deliveryId: z.string(),
			text: z.string().min(1).max(4096),
		})
		.strict(),
]);
type Command = z.infer<typeof commandSchema>;
type Scope = z.infer<typeof scopeSchema>;

/** Runs only on the explicitly selected child entry point. Stdin belongs to its trusted parent. */
export async function serveReefLocalSession(session: AgentSession, launch: unknown): Promise<void> {
	const binding = Object.freeze({
		...identity.parse(launch),
		reefIncarnation: randomUUID(),
		lifetimeId: session.boundDeliveryDrainStatus().incarnationId,
	});
	const emit = (record: Record<string, unknown>) => process.stdout.write(`${JSON.stringify(record)}\n`);
	const reject = (reason: string) => ({ kind: "rejected", reason });
	const matches = (value: z.infer<typeof bindingSchema>) =>
		value.registryId === binding.registryId &&
		value.agentId === binding.agentId &&
		value.enrollment === binding.enrollment &&
		value.hostId === binding.hostId &&
		value.reefIncarnation === binding.reefIncarnation &&
		value.lifetimeId === binding.lifetimeId;
	let authorized: Scope | undefined;
	let cutoff: { readonly cutoffId: string; readonly closedIds: readonly string[] } | undefined;
	let enabled = true;
	let delivery: string | undefined;
	let prompting = false;
	function dispatch(frame: Command): Record<string, unknown> {
		if (
			session.boundDeliveryDrainStatus().incarnationId !== binding.lifetimeId ||
			("scope" in frame && !matches(frame.scope)) ||
			("binding" in frame && !matches(frame.binding))
		)
			return reject("stale_binding");
		switch (frame.command) {
			case "authorize_prepare":
				if (authorized && authorized.operationId !== frame.scope.operationId)
					return reject("unauthorized_operation");
				authorized ??= Object.freeze({ ...binding, operationId: frame.scope.operationId });
				return { kind: "authorized", scope: authorized };
			case "apply_cutoff": {
				if (authorized?.operationId !== frame.scope.operationId) return reject("unauthorized_operation");
				if (!cutoff) {
					if (session.boundDeliveryDrainStatus().status !== "unconfirmed") return reject("cutoff_already_exists");
					session.retireBoundDeliveries();
					const snapshot = session.boundDeliveryDrainStatus();
					if (snapshot.status === "unconfirmed") throw new Error("Missing cutoff snapshot");
					cutoff = Object.freeze({
						cutoffId: randomUUID(),
						closedIds: snapshot.attempts.map((a) => a.deliveryId),
					});
				}
				return { kind: "applied", scope: authorized, ...cutoff };
			}
			case "read_drain": {
				if (!cutoff || authorized?.operationId !== frame.scope.operationId) return { kind: "unconfirmed" };
				const { incarnationId: _, ...snapshot } = session.boundDeliveryDrainStatus();
				if (
					snapshot.status === "unconfirmed" ||
					snapshot.attempts.length !== cutoff.closedIds.length ||
					!snapshot.attempts.every((a, i) => a.deliveryId === cutoff?.closedIds[i])
				)
					throw new Error("Drain no longer matches the closed set");
				return { kind: "drain", scope: authorized, ...cutoff, ...snapshot };
			}
			case "disable":
				enabled = false;
				return { kind: "disabled" };
			case "admit": {
				if (!enabled) return reject("disabled");
				if (cutoff || session.boundDeliveryDrainStatus().status !== "unconfirmed") return reject("session_retired");
				if (delivery !== undefined) return reject("session_delivery_used");
				if (
					frame.deliveryId !== `reef:${binding.registryId}/${frame.messageId}` ||
					Buffer.byteLength(frame.text, "utf8") > 4096 ||
					!frame.text.trim()
				)
					return reject("invalid_delivery");
				// Keep the one-attempt latch even if the underlying admission throws after a handoff.
				delivery = frame.deliveryId;
				const result = session.externalAdmission.admit(
					{ delivery_id: frame.deliveryId, deliverAs: "followUp", whenIdle: "queue", text: frame.text },
					{
						retirementBound: true,
						onBoundOutcome: (deliveryId, outcome) => {
							emit({ event: "writer-outcome", binding, deliveryId, ...outcome });
						},
					},
				);
				if (result.kind !== "queued") throw new Error("Bound admission did not queue");
				return { kind: "admitted", deliveryId: delivery };
			}
			case "prompt":
				if (prompting) return reject("prompt_in_progress");
				prompting = true;
				void session.prompt(frame.text).then(
					() => {
						prompting = false;
						emit({ event: "prompt-ended" });
					},
					() => {
						prompting = false;
						emit({ event: "prompt-failed" });
					},
				);
				return { kind: "prompt-started" };
		}
	}
	const closed = Promise.withResolvers<void>();
	const fail = (error: Error) => closed.reject(error);
	process.stdin.once("end", closed.resolve);
	process.stdin.once("error", fail);
	const detach = attachJsonlLineReader(
		process.stdin,
		(line) => {
			try {
				const frame = commandSchema.parse(JSON.parse(line));
				emit({ id: frame.id, ...dispatch(frame) });
			} catch (error) {
				closed.reject(error);
			}
		},
		{ maxLineLength: 32768 },
	);
	try {
		emit({ event: "launch-bound", binding, transcript: session.sessionManager.getSessionFile() });
		await closed.promise;
	} finally {
		detach();
		process.stdin.off("end", closed.resolve);
		process.stdin.off("error", fail);
		process.stdin.pause();
	}
}
