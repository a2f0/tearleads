# frozen_string_literal: true

require 'zip'

# Checks the native libraries packaged in an Android App Bundle or APK beyond
# their presence: Google Play requires every 64-bit library of an app that
# targets Android 15 or later to align its loadable segments to 16 KB pages,
# only the Tearleads libraries the app loads may ship, and a bundle must carry
# their debug symbols.
module AndroidArchiveLibraries
  class Error < StandardError; end

  PAGE_SIZE = 16 * 1024
  PAGE_SIZE_ABIS = %w[arm64-v8a x86_64].freeze
  PT_LOAD = 1
  ELF_HEADER_SIZE = 0x40
  PROGRAM_HEADER_SIZE = 0x38
  DEBUG_SYMBOLS_DIR = 'BUNDLE-METADATA/com.android.tools.build.debugsymbols'

  module_function

  def verify!(archive_path, lib_prefix, expected_tearleads_libraries)
    Zip::File.open(archive_path) do |zip_file|
      libraries = zip_file.select { |entry| entry.name.start_with?("#{lib_prefix}/") && entry.name.end_with?('.so') }
      verify_tearleads_libraries!(archive_path, libraries.map(&:name), expected_tearleads_libraries)
      verify_page_alignment!(archive_path, libraries.select { |entry| page_size_abi?(entry.name) })
      verify_debug_symbols!(archive_path, zip_file, libraries.map(&:name)) if archive_path.end_with?('.aab')
    end
    archive_path
  end

  # The Android Gradle plugin strips each library with its NDK and adds the
  # removed symbols to the bundle, where Play reads them. Without that NDK it
  # only warns, then packages the libraries unstripped and adds none.
  def verify_debug_symbols!(archive_path, zip_file, names)
    missing = names.select { |name| File.basename(name).start_with?('libtearleads_') }.filter_map do |name|
      symbols = "#{DEBUG_SYMBOLS_DIR}/#{File.basename(File.dirname(name))}/#{File.basename(name)}.dbg"
      symbols if zip_file.find_entry(symbols).nil?
    end
    return if missing.empty?

    raise Error, "Android App Bundle #{archive_path} lacks native debug symbols: #{missing.join(', ')}"
  end

  def verify_tearleads_libraries!(archive_path, names, expected)
    unexpected = names.select do |name|
      library = File.basename(name)
      library.start_with?('libtearleads_') && !expected.include?(library)
    end
    return if unexpected.empty?

    raise Error, "Android archive #{archive_path} packages unexpected Tearleads libraries: #{unexpected.join(', ')}"
  end

  def verify_page_alignment!(archive_path, entries)
    misaligned = entries.filter_map do |entry|
      alignments = load_alignments(entry.get_input_stream.read)
      "#{entry.name} (#{alignments.min})" if alignments.empty? || alignments.min < PAGE_SIZE
    rescue Error => e
      "#{entry.name} (#{e.message})"
    end
    return if misaligned.empty?

    raise Error, "Android archive #{archive_path} packages libraries not aligned to 16 KB pages: " \
                 "#{misaligned.join(', ')}"
  end

  def page_size_abi?(name)
    PAGE_SIZE_ABIS.include?(File.basename(File.dirname(name)))
  end

  # The alignment of each PT_LOAD program header in a 64-bit little-endian ELF
  # shared library, the format of both 64-bit Android ABIs.
  def load_alignments(bytes)
    program_headers(bytes.b).filter_map do |header|
      header.byteslice(0x30, 8).unpack1('Q<') if header.unpack1('L<') == PT_LOAD
    end
  end

  # The program headers at the offset, size, and count the file header gives.
  def program_headers(bytes)
    unless bytes.bytesize >= ELF_HEADER_SIZE && bytes.start_with?("\x7FELF\x02\x01".b)
      raise Error, 'not a 64-bit little-endian ELF file'
    end

    offset = bytes.byteslice(0x20, 8).unpack1('Q<')
    entry_size, count = bytes.byteslice(0x36, 4).unpack('S<S<')
    Array.new(count) do |index|
      header = bytes.byteslice(offset + (index * entry_size), entry_size)
      raise Error, 'truncated program header' if header.nil? || header.bytesize < PROGRAM_HEADER_SIZE

      header
    end
  end
end
