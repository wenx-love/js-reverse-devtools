(function ($) {
  $.fn.jpage = function (options) {
    var opts = options, start = 1, end = opts.perPage * opts.groupSize;
    $.ajax({type: 'post', data: opts.ajaxParam,
      url: opts.proxyUrl + "?startrecord=" + start + "&endrecord=" + end + "&perpage=" + opts.perPage});
  };
})(jQuery);
