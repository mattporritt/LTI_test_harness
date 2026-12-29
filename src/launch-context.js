// What the launch inspector says about where a launch came from, and which content it accepts.
import { LTI, DL, escapeHTML as e } from './protocol.js';
import { SELECTION_REQUEST, acceptsMediaType } from './content-item.js';
import { TYPES, mediaTypeOf } from './deep-linking.js';

export const SAMPLE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKklEQVR4nGNQrmmmKWIYtWDUglELRi0YtWDUglELRi0YtWDUglELhooFAKgoiD2XuHKtAAAAAElFTkSuQmCC', 'base64');

/** The Deep Linking types that the platform accepts. LTI 1.1 says so with media types. */
export function acceptedTypes(launch) {
  if (launch.messageType === SELECTION_REQUEST) return TYPES.filter(type => acceptsMediaType(launch.claims.accept_media_types, mediaTypeOf({ type, ...(type === 'file' ? { mediaType: 'text/plain' } : {}) })));
  const types = launch.claims[DL + 'deep_linking_settings']?.accept_types;
  return Array.isArray(types) ? TYPES.filter(type => types.includes(type)) : [];
}

const parts = entries => entries.filter(([, value]) => value !== undefined && value !== '').map(([name, value]) => `${name}: ${Array.isArray(value) ? value.join(', ') : typeof value === 'object' ? JSON.stringify(value) : value}`).join(' · ');

function rows(launch) {
  const claims = launch.claims;
  if (launch.version === '1.3') {
    const context = claims[LTI + 'context'] ?? {};
    const resource = claims[LTI + 'resource_link'];
    const presentation = claims[LTI + 'launch_presentation'] ?? {};
    const settings = claims[DL + 'deep_linking_settings'];
    return [
      ['Context (course)', parts([['id', context.id], ['title', context.title], ['label', context.label], ['type', context.type]])],
      ['Resource link (activity)', resource ? parts([['id', resource.id], ['title', resource.title]]) : 'None: not launched from an activity'],
      // The return URL is left out: it can carry a platform session key.
      ['Presentation', parts([['document target', presentation.document_target], ['locale', presentation.locale], ['width', presentation.width], ['height', presentation.height]])],
      ['Roles', claims[LTI + 'roles']?.map(role => role.split(/[#/]/).pop()).join(', ')],
      ['Deep Linking settings', settings && parts(['accept_types', 'accept_media_types', 'accept_presentation_document_targets', 'accept_multiple', 'accept_lineitem', 'title', 'text'].map(name => [name, settings[name]]))],
      ['Custom parameters', parts(Object.entries(claims[LTI + 'custom'] ?? {}))],
    ];
  }
  const fields = names => parts(names.map(name => [name, claims[name]]));
  return [
    ['Context (course)', fields(['context_id', 'context_title', 'context_label', 'context_type'])],
    ['Resource link (activity)', claims.resource_link_id ? fields(['resource_link_id', 'resource_link_title']) : 'None: not launched from an activity'],
    ['Presentation', fields(['launch_presentation_document_target', 'launch_presentation_locale'])],
    ['Roles', claims.roles],
    ['Content selection', fields(['accept_media_types', 'accept_presentation_document_targets', 'accept_multiple'])],
    ['Custom parameters', parts(Object.entries(claims).filter(([name]) => name.startsWith('custom_')))],
  ];
}

export function launchContext(launch) {
  return `<section><h2>Launch context</h2><table>${rows(launch).filter(([, value]) => value).map(([name, value]) => `<tr><th scope="row">${e(name)}</th><td>${e(value)}</td></tr>`).join('')}</table></section>`;
}
