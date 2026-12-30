import { useState } from 'react';
import { VARIABLES } from '../variables.js';

/**
 * Chips that drop a {{variable}} into the prefill box at the cursor. The signer never sees the
 * braces: the server replaces them with the employee's own details at the moment they sign, so a
 * template written once reads correctly for everyone it is sent to.
 */
export default function VariablePalette({ value = '', onChange, inputRef, maxLength = 500, alwaysOpen = false, toggleLabel = 'Insert a variable' }) {
  const [open, setOpen] = useState(alwaysOpen);

  const insert = (name) => {
    const token = `{{${name}}}`;
    const el = inputRef?.current;
    const at = el && document.activeElement === el ? el.selectionStart : value.length;
    const next = value.slice(0, at) + token + value.slice(el && document.activeElement === el ? el.selectionEnd : value.length);
    onChange(next.slice(0, maxLength));
    if (el) {
      requestAnimationFrame(() => {
        el.focus();
        const caret = Math.min(at + token.length, maxLength);
        el.setSelectionRange(caret, caret);
      });
    }
  };

  return (
    <div className="var-palette">
      {!alwaysOpen && (
        <button type="button" className="btn small ghost var-toggle" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
          {open ? '▾' : '▸'} {toggleLabel}
        </button>
      )}
      {open && (
        <>
          <div className="var-chips">
            {VARIABLES.map(([name, label]) => (
              <button key={name} type="button" className="var-chip" title={`{{${name}}}`} onClick={() => insert(name)}>
                {label}
              </button>
            ))}
          </div>
          <p className="muted small tight">
            Filled in from the signer's employee record when they sign. One left empty is removed, not printed.
          </p>
        </>
      )}
    </div>
  );
}
