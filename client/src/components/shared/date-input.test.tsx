import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import i18n from '@/i18n';
import { DateInput } from './date-input';
import { Field } from './field';
import { withValidDates } from './valid-dates';

beforeAll(async () => {
  await i18n.changeLanguage('id');
});

const REFUSAL = 'Tanggal tidak valid. Isi dd/mm/yyyy.';

function Harness({ onSave, form = true, initial = '' }: { onSave: (day: string) => void; form?: boolean; initial?: string }) {
  const [day, setDay] = useState(initial);
  const fields = (
    <Field label="Jatuh tempo">
      <DateInput value={day} onChange={setDay} />
    </Field>
  );
  return form ? (
    <form noValidate onSubmit={(e) => { e.preventDefault(); onSave(day); }}>
      {fields}
      <button type="submit">Simpan</button>
    </form>
  ) : (
    <div role="dialog">
      {fields}
      <button type="button" onClick={withValidDates(() => onSave(day))}>Simpan</button>
    </div>
  );
}

const field = () => screen.getByLabelText('Jatuh tempo');
const type = (text: string) => fireEvent.change(field(), { target: { value: text } });
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));

describe('DateInput', () => {
  it('says that 31 February is not a date as soon as it is typed', () => {
    render(<Harness onSave={vi.fn()} />);
    type('31022026');
    expect(field()).toHaveValue('31/02/2026');
    expect(screen.getByRole('alert')).toHaveTextContent(REFUSAL);
    expect(field()).toBeInvalid();
    expect(field()).toHaveAccessibleDescription(REFUSAL);
  });

  it('waits until the field is left before it calls a half typed date invalid', () => {
    render(<Harness onSave={vi.fn()} />);
    type('1202');
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.blur(field());
    expect(screen.getByRole('alert')).toHaveTextContent(REFUSAL);
    type('12022026');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(field()).toBeValid();
  });

  it.each([['a form', true], ['a save button without a form', false]])('does not save an invalid date in %s', (_name, form) => {
    const onSave = vi.fn();
    render(<Harness onSave={onSave} form={form} initial="2026-03-01" />);
    type('3102');
    save();
    expect(onSave).not.toHaveBeenCalled();
    expect(field()).toHaveFocus();
    expect(screen.getByRole('alert')).toHaveTextContent(REFUSAL);

    type('28022026');
    save();
    expect(onSave).toHaveBeenCalledExactlyOnceWith('2026-02-28');
  });

  it('saves an emptied date: empty is not invalid', () => {
    const onSave = vi.fn();
    render(<Harness onSave={onSave} initial="2026-03-01" />);
    type('');
    save();
    expect(onSave).toHaveBeenCalledExactlyOnceWith('');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('shows the kept date again when an emptied field is left and the page did not take the empty value', () => {
    const onChange = vi.fn();
    render(<DateInput aria-label="Jatuh tempo" value="2026-11-15" onChange={onChange} />);
    type('');
    expect(onChange).toHaveBeenCalledExactlyOnceWith('');
    expect(field()).toHaveValue('');
    fireEvent.blur(field());
    expect(field()).toHaveValue('15/11/2026');
  });

  it('shows the kept date when the calendar is cleared and the page did not take the empty value', () => {
    const { container } = render(<DateInput aria-label="Jatuh tempo" value="2026-11-15" onChange={vi.fn()} />);
    fireEvent.change(container.querySelector('input[type="date"]') as HTMLElement, { target: { value: '' } });
    expect(field()).toHaveValue('15/11/2026');
  });

  it('stays empty when the page takes the empty value, typed or from the calendar', () => {
    const { container } = render(<Harness onSave={vi.fn()} initial="2026-03-01" />);
    type('');
    fireEvent.blur(field());
    expect(field()).toHaveValue('');
    type('01032026');
    fireEvent.change(container.querySelector('input[type="date"]') as HTMLElement, { target: { value: '' } });
    expect(field()).toHaveValue('');
  });

  it('blocks a native date and time that is not complete, in the same dialog', () => {
    const onSave = vi.fn();
    render(
      <div role="dialog">
        <input type="datetime-local" aria-label="Mulai" />
        <button type="button" onClick={withValidDates(onSave)}>Simpan</button>
      </div>,
    );
    const start = screen.getByLabelText('Mulai');
    Object.defineProperty(start, 'validity', { value: { badInput: true } });
    fireEvent.click(screen.getByRole('button', { name: 'Simpan' }));
    expect(onSave).not.toHaveBeenCalled();
    expect(start).toHaveFocus();
  });

  it('ignores an invalid date outside the dialog that saves', async () => {
    const onSave = vi.fn();
    render(
      <>
        <DateInput id="filter" value="" onChange={vi.fn()} />
        <Harness onSave={onSave} form={false} />
      </>,
    );
    fireEvent.change(document.getElementById('filter') as HTMLElement, { target: { value: '31022026' } });
    save();
    expect(onSave).toHaveBeenCalledOnce();
  });

  it('is in English for an English user', async () => {
    await i18n.changeLanguage('en');
    render(<Harness onSave={vi.fn()} />);
    type('31022026');
    expect(screen.getByRole('alert')).toHaveTextContent('Invalid date. Enter dd/mm/yyyy.');
    await i18n.changeLanguage('id');
  });
});
