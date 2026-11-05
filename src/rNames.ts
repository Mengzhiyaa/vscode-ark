/** R keywords and special constants that cannot be assignment targets. */
export const R_RESERVED_NAMES = [
    'if',
    'else',
    'repeat',
    'while',
    'function',
    'for',
    'next',
    'break',
    'in',
    'TRUE',
    'FALSE',
    'NULL',
    'Inf',
    'NaN',
    'NA',
    'NA_integer_',
    'NA_real_',
    'NA_complex_',
    'NA_character_',
    '...',
];

/** An ASCII R name starts with a letter, or a dot not followed by a digit. */
export const SYNTACTIC_R_NAME = /^(?:[a-zA-Z]|\.(?![0-9]))[a-zA-Z0-9._]*$/;

export function isSyntacticRName(name: string): boolean {
    return name === name.trim() && SYNTACTIC_R_NAME.test(name) && !R_RESERVED_NAMES.includes(name);
}
