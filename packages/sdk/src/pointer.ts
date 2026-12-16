// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Syed Arman

/**
 * An RFC 6901 JSON pointer. A segment cannot hold "/", so each "/" can match in
 * one way only and a malformed pointer is refused in linear time.
 */
export const JSON_POINTER = /^(?:\/(?:[^~/]|~[01])*)*$/;
