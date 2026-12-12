export default {
  id: 'pi-intercom',
  start({ id, services, onStop }) {
    onStop(services.readInputs.register(id, ['intercom_message']));
  },
};
