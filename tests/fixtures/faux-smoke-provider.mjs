import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";

export default function (pi) {
  const faux = fauxProvider();
  faux.setResponses([
    fauxAssistantMessage(
      fauxToolCall("web_fetch", {
        url: "data:text/plain,Harness%20smoke%20fixture",
      }),
      { stopReason: "toolUse" },
    ),
    (context) => {
      const result = context.messages.findLast(
        (message) =>
          message.role === "toolResult" && message.toolName === "web_fetch",
      );
      const text = result?.content.find((part) => part.type === "text")?.text;
      if (!text || result.isError)
        throw new Error("Expected a successful web_fetch result");
      return fauxAssistantMessage(`Read: ${text}`);
    },
  ]);
  pi.registerProvider(faux.provider);
}
