import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	CallToolRequestSchema,
	ListResourcesRequestSchema,
	ListToolsRequestSchema,
	ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
	{ name: "mock-codemode-target", version: "1.0.0" },
	{ capabilities: { tools: {}, resources: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
	tools: [
		{
			name: "echo",
			description: "Echo a message back with prefix.",
			inputSchema: {
				type: "object",
				properties: { message: { type: "string" } },
				required: ["message"],
			},
		},
		{
			name: "add",
			description: "Add two numbers.",
			inputSchema: {
				type: "object",
				properties: { a: { type: "number" }, b: { type: "number" } },
				required: ["a", "b"],
			},
		},
	],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
	const { name, arguments: args = {} } = req.params;
	if (name === "echo") {
		return { content: [{ type: "text", text: `echo:${args.message}` }] };
	}
	if (name === "add") {
		const sum = Number(args.a) + Number(args.b);
		return {
			content: [{ type: "text", text: JSON.stringify({ sum }) }],
			structuredContent: { sum },
		};
	}
	return { content: [{ type: "text", text: `Unknown tool: ${name}` }], isError: true };
});

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
	resources: [
		{
			uri: "mock://info",
			name: "Mock Info",
			mimeType: "text/plain",
		},
	],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
	return {
		contents: [
			{
				uri: req.params.uri,
				mimeType: "text/plain",
				text: "hello-from-mock-resource",
			},
		],
	};
});

const transport = new StdioServerTransport();
await server.connect(transport);
