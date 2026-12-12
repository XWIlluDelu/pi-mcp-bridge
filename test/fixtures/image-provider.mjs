import { fauxProvider, fauxAssistantMessage } from './pi.mjs';
import { imageEvidence } from './image-input.mjs';

function imageReply(context) {
  const message = context.messages.findLast((message) => message.role === 'user');
  const images = Array.isArray(message?.content)
    ? message.content.filter((block) => block.type === 'image')
    : [];
  // Observe actual provider input, not an input event or a Bridge request.
  // Digest only the test image bytes: do not echo large base64 into model output.
  return fauxAssistantMessage('IMAGE_CONTEXT:' + JSON.stringify(images.map(imageEvidence)));
}
export default function (pi) {
  pi.on('input', (event) => {
    if (event.text.startsWith('HANDLE_IMAGE_TEST')) {
      const evidence = event.images?.map(imageEvidence);
      if (!evidence?.length || !event.text.includes(evidence[0].sha256))
        throw new Error('INPUT_IMAGE_CHANGED');
      pi.appendEntry('image-input-fixture', evidence);
      return { action: 'handled' };
    }
    if (event.text === 'TRANSFORM_IMAGE_TEST')
      return { action: 'transform', text: 'IMAGE_TRANSFORMED', images: [] };
  });
  pi.on('before_agent_start', async (event, ctx) => {
    if (event.messageType === 'user' && event.images?.length)
      await pi.setModel(ctx.modelRegistry.find(ctx.model.provider, 'vision'));
  });
  globalThis.fetch = async () => {
    throw new Error('Image fixture blocks network');
  };
  const faux = fauxProvider({
    provider: 'image-fixture',
    models: [
      { id: 'vision', input: ['text', 'image'] },
      { id: 'text-only', input: ['text'] },
    ],
    tokensPerSecond: 10000,
  });
  faux.setResponses([imageReply]);
  pi.registerProvider(faux.provider);
}
