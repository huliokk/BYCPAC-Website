'use strict';

window.initializeTicketCheckout({
    prefix: 'hosted', formId: 'hostedTicketForm',
    configEndpoint: '/api/sandbox-hosted-config', paymentEndpoint: '/api/sandbox-payment-link',
    adultCents: 2500, childCents: 1500, storageKey: 'ocoa-sandbox-checkout'
});
