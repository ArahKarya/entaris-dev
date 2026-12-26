import { useState, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import i18n from '@/i18n';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { Field } from '@/components/shared';
import { MoneyInput } from '@/components/payment-requests/MoneyInput';
import { RupiahField } from '@/components/purchase-cash/RupiahField';
import { NumberInput } from './number-input';

afterEach(async () => {
  await act(async () => {
    await i18n.changeLanguage('id');
  });
});
const english = () =>
  act(async () => {
    await i18n.changeLanguage('en');
  });

const field = () => screen.getByLabelText<HTMLInputElement>('Jumlah');

/** Changes the text the way a browser does: new text, caret and the kind of input. */
function input(el: HTMLInputElement, text: string, caret: number, init: { inputType: string; data?: string }) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(el, text);
  el.setSelectionRange(caret, caret);
  fireEvent(el, new InputEvent('input', { bubbles: true, ...init }));
}
function type(el: HTMLInputElement, text: string) {
  el.focus();
  for (const ch of text) {
    const at = el.selectionStart ?? el.value.length;
    input(el, el.value.slice(0, at) + ch + el.value.slice(el.selectionEnd ?? at), at + 1, { inputType: 'insertText', data: ch });
  }
}
const paste = (el: HTMLInputElement, text: string) => input(el, text, text.length, { inputType: 'insertFromPaste', data: text });

function Quantity({ start = '', onValue, ...props }: { start?: string | number; onValue?: (v: string) => void; min?: number; step?: string }) {
  const [value, setValue] = useState<string | number>(start);
  return (
    <Field label="Jumlah">
      <NumberInput
        {...props}
        value={value}
        onChange={(e) => {
          setValue(e.target.value);
          onValue?.(e.target.value);
        }}
      />
    </Field>
  );
}
function Money({ start = null, onValue }: { start?: number | null; onValue: (v: number | null) => void }) {
  const [value, setValue] = useState<number | null>(start);
  return <MoneyInput aria-label="Jumlah" value={value} onChange={(v) => { setValue(v); onValue(v); }} />;
}
function Rupiah({ onValue }: { onValue: (v: number) => void }) {
  const [value, setValue] = useState(0);
  return <RupiahField aria-label="Jumlah" value={value} onChange={(v) => { setValue(v); onValue(v); }} />;
}

describe('number field (2: a dot groups thousands)', () => {
  it('250.000.000 is 250 million and is shown grouped', () => {
    const onValue = vi.fn();
    render(<Quantity onValue={onValue} />);
    type(field(), '250.000.000');
    expect(onValue).toHaveBeenLastCalledWith('250000000');
    expect(field()).toHaveValue('250.000.000');
  });

  it('1.500 is one thousand five hundred; digits alone are grouped while typing', () => {
    const onValue = vi.fn();
    render(<Quantity onValue={onValue} />);
    type(field(), '1.500');
    expect(onValue).toHaveBeenLastCalledWith('1500');
    type(field(), '00');
    expect(field()).toHaveValue('150.000');
    expect(onValue).toHaveBeenLastCalledWith('150000');
  });

  it('1,5 stays easy to type and is stored as 1.5', () => {
    const onValue = vi.fn();
    render(<Quantity onValue={onValue} />);
    type(field(), '1,5');
    expect(field()).toHaveValue('1,5');
    expect(onValue).toHaveBeenLastCalledWith('1.5');
    fireEvent.blur(field());
    expect(field()).toHaveValue('1,5');
    expect(field()).not.toHaveAttribute('aria-invalid');
  });

  it('0,5 can be typed in a form that shows zero as an empty field', () => {
    function Zero() {
      const [n, setN] = useState(0);
      return <NumberInput aria-label="Jumlah" value={n || ''} onChange={(e) => setN(Number(e.target.value) || 0)} />;
    }
    render(<Zero />);
    type(field(), '0,5');
    expect(field()).toHaveValue('0,5');
    fireEvent.blur(field());
    expect(field()).toHaveValue('0,5');
  });

  it('the caret stays in place when a digit is typed in the middle', () => {
    render(<Quantity start="1500000" />);
    expect(field()).toHaveValue('1.500.000');
    field().focus();
    field().setSelectionRange(1, 1);
    type(field(), '2');
    expect(field()).toHaveValue('12.500.000');
    expect([2, 3]).toContain(field().selectionStart);
  });

  it('pastes an amount from a bank statement', () => {
    const onValue = vi.fn();
    render(<Quantity onValue={onValue} />);
    paste(field(), '1.500.000,00');
    expect(onValue).toHaveBeenLastCalledWith('1500000.00');
    expect(field()).toHaveValue('1.500.000');
    paste(field(), 'Rp 1.500');
    expect(onValue).toHaveBeenLastCalledWith('1500');
  });

  it('text that cannot be read is an error at the field and no value', () => {
    const onValue = vi.fn();
    render(<Quantity onValue={onValue} />);
    type(field(), '1.5');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.blur(field());
    expect(field()).toHaveValue('1.5');
    expect(onValue).toHaveBeenLastCalledWith('');
    expect(field()).toHaveAttribute('aria-invalid', 'true');
    expect(field()).toHaveAccessibleDescription(/titik = ribuan, koma = desimal/i);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    paste(field(), '1,500');
    expect(screen.getByRole('alert')).toHaveTextContent('1,500');
  });

  it('a value set by the form replaces unreadable text and what was typed', () => {
    function WithMax() {
      const [v, setV] = useState<string | number>('');
      return (
        <>
          <NumberInput aria-label="Jumlah" value={v} onChange={(e) => setV(e.target.value)} />
          <button onClick={() => setV(750000)}>max</button>
          <button onClick={() => setV('')}>reset</button>
        </>
      );
    }
    render(<WithMax />);
    paste(field(), '1,500');
    fireEvent.click(screen.getByText('max'));
    expect(field()).toHaveValue('750.000');
    expect(screen.queryByRole('alert')).toBeNull();
    type(field(), '5');
    fireEvent.click(screen.getByText('reset'));
    expect(field()).toHaveValue('');
  });

  it('more decimals than the field stores are refused at the field', () => {
    render(<Quantity step="0.01" />);
    type(field(), '1,500');
    expect(screen.getByRole('alert')).toHaveTextContent('2 angka');
  });
});

describe('number field in English (12)', () => {
  it('reads the format it shows', async () => {
    await english();
    const onValue = vi.fn();
    render(<Money start={250000} onValue={onValue} />);
    expect(field()).toHaveValue('250,000');
    type(field(), '0');
    expect(onValue).toHaveBeenLastCalledWith(2500000);
    expect(field()).toHaveValue('2,500,000');
  });
  it('1,500,000 is one and a half million', async () => {
    await english();
    const onValue = vi.fn();
    render(<Money onValue={onValue} />);
    type(field(), '1,500,000');
    expect(onValue).toHaveBeenLastCalledWith(1500000);
  });
  it('undo gives back a readable amount', () => {
    const onValue = vi.fn();
    render(<Quantity start="1500000" onValue={onValue} />);
    input(field(), '1.500.00', 8, { inputType: 'historyUndo' });
    expect(field()).toHaveValue('150.000');
    expect(onValue).toHaveBeenLastCalledWith('150000');
  });
  it('explains the English marks', async () => {
    await english();
    render(<Quantity />);
    paste(field(), 'Rp 1.500');
    expect(screen.getByRole('alert')).toHaveTextContent(/1\.500.*type it again/i);
  });
});

describe('Rupiah field (19: a comma starts the decimals)', () => {
  it('150000,00 stays 150 thousand', () => {
    const onValue = vi.fn();
    render(<Rupiah onValue={onValue} />);
    type(field(), '150000,00');
    expect(onValue).toHaveBeenLastCalledWith(150000);
    fireEvent.blur(field());
    expect(field()).toHaveValue('150.000');
  });
  it('keeps the cents', () => {
    const onValue = vi.fn();
    render(<Rupiah onValue={onValue} />);
    paste(field(), 'Rp 1.500.000,50');
    expect(onValue).toHaveBeenLastCalledWith(1500000.5);
    expect(field()).toHaveValue('1.500.000,5');
  });
});

describe('saving while a number cannot be read', () => {
  const setup = (children: ReactNode) => {
    const save = vi.fn();
    const cancel = vi.fn();
    render(
      <Dialog open>
        <DialogContent>
          <DialogTitle>Form</DialogTitle>
          <form onSubmit={(e) => { e.preventDefault(); save(); }}>
            <Quantity />
            {children}
            <button type="submit">kirim</button>
          </form>
          <Button variant="outline" onClick={cancel}>batal</Button>
          <Button onClick={save}>simpan</Button>
          <Button variant="outline" data-saves onClick={save}>draf</Button>
        </DialogContent>
      </Dialog>,
    );
    return { save, cancel };
  };

  it('every save is stopped at the field, cancel still works', () => {
    const { save, cancel } = setup(null);
    type(field(), '1.5');
    for (const name of ['simpan', 'draf', 'kirim']) fireEvent.click(screen.getByText(name));
    fireEvent.submit(field().form!);
    expect(save).not.toHaveBeenCalled();
    expect(field()).toHaveFocus();
    expect(screen.getByRole('alert')).toBeInTheDocument();
    fireEvent.click(screen.getByText('batal'));
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('saving works again once the number is readable', () => {
    const { save } = setup(null);
    type(field(), '1.5');
    fireEvent.click(screen.getByText('simpan'));
    type(field(), '00');
    fireEvent.click(screen.getByText('simpan'));
    expect(save).toHaveBeenCalledOnce();
  });
});

describe('keypad of the phone', () => {
  const on = (userAgent: string, platform = '', maxTouchPoints = 0) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
    vi.spyOn(navigator, 'platform', 'get').mockReturnValue(platform);
    Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: maxTouchPoints });
  };
  afterEach(() => {
    vi.restoreAllMocks();
    Reflect.deleteProperty(navigator, 'maxTouchPoints');
  });
  const mode = (step?: string) => {
    const { unmount } = render(<NumberInput aria-label="Jumlah" value="" step={step} inputMode="decimal" />);
    const found = field().inputMode;
    unmount();
    return found;
  };

  // The decimal keypad of iOS has only the mark of the phone's region.
  it.each([['iPhone', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 'iPhone', 5], ['iPad', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel', 5]])(
    'on an %s a field with decimals gets the keyboard with both marks', (_name, agent, platform, touch) => {
      on(agent, platform, touch);
      expect(mode('0.01')).toBe('text');
      expect(mode()).toBe('text');
      expect(mode('1')).toBe('decimal');
    });

  it.each([['Android', 'Mozilla/5.0 (Linux; Android 15)', 'Linux armv8l', 5], ['Mac', 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', 'MacIntel', 0]])(
    'on %s the number keypad stays', (_name, agent, platform, touch) => {
      on(agent, platform, touch);
      expect(mode('0.01')).toBe('decimal');
    });
});
